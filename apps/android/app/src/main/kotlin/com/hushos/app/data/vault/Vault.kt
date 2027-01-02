package com.hushos.app.data.vault

import com.hushos.app.data.drive.ItemKind
import com.hushos.app.data.drive.Alike
import com.hushos.app.data.drive.versionInFull
import com.hushos.app.data.drive.atHand
import com.hushos.app.data.drive.wholeOrNull
import com.hushos.app.data.drive.light
import com.hushos.app.data.drive.whole
import com.hushos.app.data.drive.RowUnread
import com.hushos.app.data.drive.ReplacedSince
import com.hushos.app.data.drive.SealedParts
import com.hushos.app.data.drive.Sealed
import com.hushos.app.data.platform.Problems
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.IdentityMoved
import com.hushos.app.data.account.MarksKey
import com.hushos.app.data.account.EarlierIdentity
import com.hushos.app.data.account.OpenedIdentities
import com.hushos.app.data.account.SettingsMark
import com.hushos.app.data.account.endsSession
import com.hushos.app.data.account.largerIdentity
import com.hushos.app.data.account.openOwnIdentity
import com.hushos.app.data.account.ownFingerprint
import com.hushos.app.data.account.succeedOwnIdentity
import com.hushos.app.data.drive.AlreadyEnded
import com.hushos.app.data.drive.ThumbnailAddresses
import com.hushos.app.data.drive.ThumbnailStore
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.ENVELOPE_SUITE
import com.hushos.app.data.drive.EmptyTrashResult
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.FilesRoots
import com.hushos.app.data.drive.FolderGone
import com.hushos.app.data.drive.IdField
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.KeepRules
import com.hushos.app.data.drive.KeptDoubt
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.KeptPlace
import com.hushos.app.data.drive.KeptStore
import com.hushos.app.data.drive.KeptUnsure
import com.hushos.app.data.drive.KeyChangeConflict
import com.hushos.app.data.drive.LinkKdf
import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.drive.NodeCache
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.millisOf
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.PublicApi
import com.hushos.app.data.drive.ROOT_NAME
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Reports
import com.hushos.app.data.drive.Restored
import com.hushos.app.data.drive.SealedRoot
import com.hushos.app.data.drive.ShareCopies
import com.hushos.app.data.drive.ShareRefused
import com.hushos.app.data.drive.ShareView
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.SharedAgain
import com.hushos.app.data.drive.TrashMove
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.UploadBegun
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.drive.WorkspaceView
import com.hushos.app.data.drive.catalogueChildren
import com.hushos.app.data.drive.catalogueRecents
import com.hushos.app.data.drive.catalogueTrash
import com.hushos.app.data.drive.catalogueUnread
import com.hushos.app.data.drive.catalogueUnreadTrash
import com.hushos.app.data.drive.ofDrive
import com.hushos.app.data.drive.refusesDrive
import com.hushos.app.data.drive.DriveRefused
import com.hushos.app.data.drive.requireAtHead
import com.hushos.app.data.drive.wellFormed
import com.hushos.app.data.drive.NotCaughtUp
import com.hushos.app.data.drive.checkShare
import com.hushos.app.data.drive.checkSuite
import com.hushos.app.data.drive.checkWritten
import com.hushos.app.data.drive.familyReading
import com.hushos.app.data.drive.heldNode
import com.hushos.app.data.drive.keptAsIs
import com.hushos.app.data.drive.refreshFamilyKept
import com.hushos.app.data.drive.ensureRoot
import com.hushos.app.data.drive.newFileMetadata
import com.hushos.app.data.drive.areaNow
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.drive.pullForWrite
import com.hushos.app.data.drive.putId
import com.hushos.app.data.drive.restoreInBatches
import com.hushos.app.data.drive.trashInBatches
import com.hushos.app.data.drive.typedName
import com.hushos.app.data.editor.EditRights
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyGuardStore
import com.hushos.app.data.families.FamilyKeyLocks
import com.hushos.app.data.families.FamilySessionState
import com.hushos.app.data.families.FamilySessions
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.FamilyUnavailable
import com.hushos.app.data.families.acceptedChainOf
import com.hushos.app.data.families.json
import com.hushos.core.CopyCard
import com.hushos.core.CoreException
import com.hushos.core.RunControl
import com.hushos.core.linkGrantee
import com.hushos.app.data.families.eachStep
import com.hushos.app.data.families.familyRecordHolds
import com.hushos.app.data.families.grantInFamily
import com.hushos.app.data.families.listMade
import com.hushos.app.data.families.requireMayShare
import com.hushos.app.data.families.endGrant
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.families.catchUpFamily
import com.hushos.app.data.families.GuardDebt
import com.hushos.app.data.families.pending
import com.hushos.app.data.photos.closePhotos
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.transfers.UploadFinish
import com.hushos.app.data.transfers.UploadNames
import com.hushos.app.data.transfers.attempt
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.transfers.trashEach
import com.hushos.app.data.trust.Contact
import com.hushos.app.data.trust.ContactGuard
import com.hushos.app.data.trust.ContactMoved
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.ContactProblem
import com.hushos.app.data.trust.GranterTrust
import com.hushos.app.data.trust.GuardUnreadable
import com.hushos.app.data.trust.GuardLate
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.trust.MountPass
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.trust.Settings
import com.hushos.app.data.trust.ShareSeals
import com.hushos.app.data.trust.SharedByMe
import com.hushos.app.data.trust.Trust
import com.hushos.app.data.trust.TrustMemory
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.app.data.trust.copyMetadataSignature
import com.hushos.app.data.trust.copyVersionSignature
import com.hushos.app.data.trust.effectivePins
import com.hushos.app.data.trust.json
import com.hushos.app.data.trust.keys
import com.hushos.app.data.trust.metadataSignature
import com.hushos.app.data.trust.metadataVerdict
import com.hushos.app.data.trust.needsReseal
import com.hushos.app.data.trust.openShare
import com.hushos.app.data.trust.readServedSettings
import com.hushos.app.data.trust.remove
import com.hushos.app.data.trust.trustGrantee
import com.hushos.app.data.trust.trustGranter
import com.hushos.app.data.trust.versionSignature
import com.hushos.core.Content
import com.hushos.core.linkReseal
import com.hushos.core.GroupRole
import com.hushos.core.MemberStatus
import com.hushos.core.MetadataContext
import com.hushos.core.NodeKeyContext
import com.hushos.core.NodeMetadata
import com.hushos.core.PhotoDetails
import com.hushos.core.PhotoKind
import com.hushos.core.withFolderColour
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.chunkDecrypt
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
import com.hushos.core.chunkRange
import com.hushos.core.contentLayout
import com.hushos.core.deviceRestore
import com.hushos.core.metadataOpen
import com.hushos.core.metadataSeal
import com.hushos.core.nodeOpen
import com.hushos.core.nodeWrap
import com.hushos.core.photoUnread
import com.hushos.core.randomBytes
import com.hushos.core.thumbnailDecrypt
import com.hushos.core.thumbnailEncrypt
import com.hushos.core.thumbnailRange
import com.hushos.core.versionOpen
import com.hushos.core.IdentityKeys
import com.hushos.core.ShareContext
import com.hushos.core.LinkContext
import com.hushos.core.linkCreate
import com.hushos.core.linkSecretOpen
import com.hushos.core.linkUrl
import com.hushos.core.recoveryPhrase
import com.hushos.core.settingsOpen
import com.hushos.core.settingsSeal
import com.hushos.core.shareSealTo
import com.hushos.core.versionReseal
import com.hushos.core.ContentKey
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.VersionStatement
import com.hushos.core.contentSuite
import com.hushos.core.historyKeyId
import com.hushos.core.Integrity
import com.hushos.core.ownIdentityOpen
import com.hushos.core.settingsKeyCreate
import com.hushos.core.settingsKeyOpen
import com.hushos.core.versionSeal
import com.hushos.core.workspaceOpen
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.time.Instant
import java.util.UUID
import kotlin.concurrent.withLock

/* What an item that doesn't open here is called, its own name unread (the web's word for it). */
const val UNREADABLE_NAME = "Unreadable item"

/*
 * A folder as it lists here: the rows that opened, and the ones that didn't as they were served (Vault.list), which a screen
 * shows are there and nothing acts on: without a key or a name, their ids say only that. `drive`: the one it was listed in,
 * which an empty folder has no row to say.
 */
data class Listed(val rows: List<Opened>, val unread: List<NodeView> = emptyList(), /* The folder itself as it was served, by `list`. */ val folder: NodeView? = null,
    /* The change number each row was served with, where `served` was asked for: the row may be a newer one held. */ val numbers: Map<String, Int?> = emptyMap(),
    val drive: String? = null)

/* With their envelopes read back in one go; one that couldn't be stays as it is. */
internal fun List<Opened>.whole(): List<Opened> = map { it.node }.whole().zip(this) { node, item -> if (node == null || node === item.node) item else item.copy(node = node) }

/* A node with its metadata opened: what every list, row and provider cursor is built from. */
data class Opened(
    val node: NodeView, val metadata: NodeMetadata,
    /* The current version's size as sealed in its own envelope: true after a restore, when the metadata still describes the newer upload. */
    val contentSize: Long? = null,
    /* In Recent: when it sorts there (`collapseRecents`), which a folder takes from the newest of what it stands in for. */
    val recentMillis: Long? = null,
    /* Whether the current version carries a small picture, by its envelope. */
    val hasPicture: Boolean = false,
) {
    /* Where its name sorts in the phone's language, made once for the row (NameOrder). */
    @Volatile internal var nameKey: com.hushos.app.data.drive.NameOrder.Key? = null
    val id get() = node.id
    val name get() = metadata.name
    val isFolder get() = node.isFolder
    val size: Long? get() = if (isFolder) null else contentSize ?: metadata.size?.toLong() ?: node.currentVersion?.plaintextSize?.toLongOrNull()
    /*
     * When it changed: the file's own date from its metadata, unless the metadata describes
     * another version than the current one (an earlier version was restored), when the
     * node's last change (the restore) is the honest answer.
     */
    val modifiedMillis: Long? get() {
        val stale = contentSize != null && metadata.size != null && metadata.size!!.toLong() != contentSize
        // Its own date is the other version's: with none of the restore's, when it changed isn't known.
        if (stale) return node.updatedMillis
        return metadata.modified.let { if (it == null) node.updatedMillis else millisOf(it) }
    }
    /* When it last changed in HushOS (an upload, a rename, a move), whatever the file's own date: what Recent goes by, as on the web. */
    val changedMillis: Long? get() = node.updatedMillis
    /* Suites 2 and 3 carry a thumbnail trailer when the sealed size says so; suite 1 never does. */
    val hasThumbnail get() = !isFolder && (node.currentVersion?.contentSuite ?: 0u) >= 2u
}

/*
 * Recent shows a folder once, not again for what it holds (the web's `collapseRecent`), as a window
 * over what changed lately: items are taken newest first by their own time, and one with a kept
 * folder above it (at any depth) is folded into that folder instead of kept. A folder kept later
 * takes in what was kept below it, so the topmost recent folder stands in for everything under it.
 * The walk stops once `limit` rows are kept, so a folder older than that window hides nothing: a
 * file changed today inside it shows on its own. `parentOf` walks up through folders not among
 * `items`; one it doesn't know ends the walk. Each row carries the newest change it stands for as
 * `recentMillis`, which Recent sorts by and shows.
 */
/* Newest first; things changed in the same moment by name, then id, as the web orders them. Each date read once: a sort compares each item many times. */
fun newestFirst(items: Collection<Opened>): List<Pair<Opened, Long?>> {
    val collator = java.text.Collator.getInstance()
    return items.map { it to it.changedMillis }
        .sortedWith(compareByDescending<Pair<Opened, Long?>> { it.second ?: 0L }.thenBy(collator) { it.first.name }.thenBy { it.first.id })
}

fun collapseRecents(items: List<Opened>, limit: Int, parentOf: (String) -> String? = { null }): List<Opened> {
    val held = items.associateBy { it.id }
    fun parent(id: String): String? = held[id]?.node?.parentId ?: parentOf(id)
    // Kept rows by id, with the newest change each stands for (null: none carried a date).
    val kept = HashMap<String, Long?>()
    // The kept folder above an id, if any: on any line of folders at most one is kept.
    fun keptAbove(id: String): String? {
        val walked = HashSet<String>()
        var current = parent(id)
        while (current != null && walked.add(current)) {
            if (kept.containsKey(current)) return current
            current = parent(current)
        }
        return null
    }
    fun newest(a: Long?, b: Long?) = if (a == null) b else if (b == null) a else maxOf(a, b)
    // Newest first, so the list never reshuffles.
    for ((item, changed) in newestFirst(held.values)) {
        if (kept.size >= limit) break
        val above = keptAbove(item.id)
        if (above != null) {
            kept[above] = newest(kept[above], changed)
            continue
        }
        var at = changed
        if (item.isFolder) {
            kept[item.id] = at
            for (id in kept.keys.toList()) if (id != item.id && keptAbove(id) == item.id) at = newest(at, kept.remove(id))
        }
        kept[item.id] = at
    }
    val collator = java.text.Collator.getInstance()
    return kept.entries.map { held.getValue(it.key) to it.value }
        .sortedWith(compareByDescending<Pair<Opened, Long?>> { it.second ?: 0L }.thenBy(collator) { it.first.name }.thenBy { it.first.id })
        .map { (item, millis) -> item.copy(recentMillis = millis) }
}

/* What changed lately, two ways: as Home's Recent shows it, and as it is, for search. */
class Recents(items: List<Opened>, limit: Int, keep: (Opened) -> Boolean, parentOf: (String) -> String?) {
    /* Home's rows: what `keep` lets through, a recent folder standing in for what it holds (`collapseRecents`). */
    val rows: List<Opened> = collapseRecents(items.filter(keep), limit, parentOf)
    /* The newest changes of every type with nothing folded in: what search falls back on before the catalogue. */
    val latest: List<Opened> = newestFirst(items).take(limit).map { it.first }
}

/*
 * A row as every list, link and provider cursor shows it: the node, its metadata, and the
 * current version's size from that version's own envelope. After a restore the metadata
 * still describes the newer upload; the envelope is what the file is now.
 */
/* Its place among names is worked out here, off the main thread, so a list or a search of thousands sorts as it is drawn. */
internal fun openedRow(node: NodeView, metadata: NodeMetadata, key: ByteArray, alike: Alike? = null) = sealedVersion(node, key).let {
    Opened(if (alike == null) node.light() else node.light(alike), metadata.lean(node.isFolder, alike), it?.plaintextSize?.toLong(), hasPicture = (it?.thumbnailBytes ?: 0u) > 0u)
}.also(com.hushos.app.data.drive.NameOrder::place)

/*
 * As the core opened it, with no map of its own for no attribute or one (a map to build in has room for more), what many say
 * alike once, and a file's photo value left out.
 */
internal fun NodeMetadata.lean(folder: Boolean, alike: Alike?) = copy(mime = mime?.let { alike?.of(it) ?: it }, attributes = when {
    !folder && PHOTO in attributes -> attributes.withoutPhoto()
    attributes.isEmpty() -> emptyMap()
    attributes.size == 1 -> attributes.entries.single().let { mapOf((alike?.of(it.key) ?: it.key) to it.value) }
    else -> attributes
})

/* The current version's size from its own envelope, or null when it doesn't open with this key. */
internal fun sealedSize(node: NodeView, key: ByteArray): Long? = sealedVersion(node, key)?.plaintextSize?.toLong()

private fun sealedVersion(node: NodeView, key: ByteArray): ContentKey? {
    val version = node.currentVersion ?: return null
    if (node.isFolder) return null
    return runCatching {
        versionOpen(VersionContext(node.workspaceId, node.id, version.id, version.objectId), version.contentSuite, key,
            base64urlDecode(version.contentKeyEnvelope), version.plaintextSize?.toULongOrNull())
    }.getOrNull()
}

/*
 * A trashed node opened, whether its old folder is in the trash too, that folder's name ("Files" for the top; a family
 * folder's own name for its), and the folders above it, nearest first, as far as this phone knows them.
 */
data class TrashItem(
    val item: Opened, val parentTrashed: Boolean, val wasIn: String? = null, val above: List<Opened> = emptyList(),
    /* Whether this person may delete it for good, as the server says: the owner or a family manager, others only what is theirs alone. */
    val mayDelete: Boolean = true,
)

/* A trashed row that didn't open here, so isn't listed: which, and the folders the server says are above it. */
data class UnreadTrash(val id: String, val above: Set<String>)

/*
 * A Trash as it was read: newest first. What is missing from it is of two kinds, which Empty Trash treats differently: a
 * whole family folder that didn't open (`unopened`: nothing in it is asked for, so all of it stays), and single rows that
 * didn't in a folder that did (`unread`: one inside a folder that is deleted goes with it).
 */
data class TrashList(val rows: List<TrashItem> = emptyList(), val unopened: Boolean = false, val unread: List<UnreadTrash> = emptyList()) {
    /* Nothing in it, and nothing missing from it. */
    val isEmpty: Boolean get() = rows.isEmpty() && !unopened && unread.isEmpty()

    companion object {
        /* Several folders' Trash as one list, newest first, with all that is missing from any of them. */
        fun joined(lists: List<TrashList>) = TrashList(
            lists.flatMap { it.rows }.sortedWith(compareByDescending<TrashItem> { it.item.node.trashedAt }.thenBy { it.item.id }), lists.any { it.unopened }, lists.flatMap { it.unread },
        )
    }
}

/*
 * What a write from the Trash is held to: the Trash it was asked for from (`groupId` the family's, null for My files', which
 * is this account's own drive and nothing else), and what the screens know and the ledger doesn't (a session that ended, a
 * family check that got no answer since), asked last of all, right before each time the request goes.
 */
class TrashGate(val groupId: String?, val allowed: () -> Boolean)

data class OpenedVersion(val content: Content, val versionId: String) {
    /* The object's layout: suite 3 is padded, so it has more chunks than the file's bytes fill; the trailing ones decrypt to nothing. */
    val layout get() = contentLayout(content.suite, content.plaintextSize, content.thumbnailBytes)
}

/*
 * The keys, opened on demand and kept while the process lives: the account key
 * from the remembered device, the workspace key from the grant, node keys under
 * their parents. A node-to-parent index persists so a document id the system
 * asks about cold is found by listing the folder it was last seen in.
 */
/* A share made, and whether checking whom it is sealed to moved whom this phone trusts (a legacy pin made first-seen, a
 * succession followed, a first guard entry), so what is drawn is judged again. */
/* `unlisted`: in a family folder, the share stands but the folder's list of shares couldn't be updated (a key change won't carry it). */
data class ShareResult(val share: OwnedShare, val trustChanged: Boolean, val unlisted: Boolean = false)

/*
 * Someone a share is about to go to, checked: their served keys are the ones the pin holds and agree with this phone's
 * guard. Checked before anything else is done for the share (a photo cleaned or replaced first included), so a changed
 * account stops it before anything changes.
 */
class CheckedGrantee internal constructor(
    internal val contact: com.hushos.app.data.trust.Contact,
    internal val keys: com.hushos.core.SealTo,
    val trustChanged: Boolean,
)

/*
 * A share or link the server made whose note in the owner's sharing ledger then failed: it opens now, but a later rotation
 * won't seal it again, so it closes then. Carries what was made, which a caller treats as granted (a cleaned copy shared
 * this way is never deleted again).
 */
class GrantUnrecorded(val granted: Any, cause: Throwable) : Exception(
    "Shared, but HushOS couldn’t note it. Share it again or it may stop opening.",
    cause,
)

/* The metadata version every file is made with. */
private const val MADE_AT = 1L

/* What sealing adds to each piece of an object. */

/* What became of a copy nobody was given: gone, kept because someone changed or shared it, or still there. */
enum class CopyRemoval { REMOVED, CHANGED, LEFT }

class Vault(internal val context: Context, val api: DriveApi) {
    // A session read before the account was wiped (a sign-out since) opens no vault: whatever it did would be the ended
    // account's, after its wipe. First, before anything here reads or writes.
    init { if (api.session.generation != Reservations.generation) throw NotAuthenticated() }

    /*
     * What this vault holds while its session lasts, a key most of all; `none` until it has one. Once that ended it is refused,
     * also to a call under way that has just opened it, and let go of. A key is never written over with zeroes: a seal still
     * running on it would go on under those.
     */
    private inner class Held<T>(private val none: T) : kotlin.properties.ReadWriteProperty<Any?, T> {
        @Volatile private var held: T = none
        init { allHeld += this }
        override fun getValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>): T { standing(); return held }
        override fun setValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>, value: T) {
            held = value
            if (closed) { drop(); throw SessionEnded() }
        }
        fun drop() { held = none }
    }
    private val allHeld = ArrayList<Held<*>>()
    private var accountKey: com.hushos.app.data.account.AccountKey? by Held(null)
    private var workspace: WorkspaceView? = null
    private var workspaceKey: ByteArray? by Held(null)
    /* The tree mirror on disk and the catalogue built from it (see Catalogue.kt); nothing is written once the account left (Mirror.write). */
    internal val mirror = Mirror.forAccount(context, api.session.generation) { closed }
    internal val thumbnails = ThumbnailStore.forAccount(context, api.session.generation) { closed }
    private val thumbnailAddresses = ThumbnailAddresses(ask = api::thumbnailUrls)
    /* The family folders' part of the mirror. */
    internal val familyMirror = com.hushos.app.data.drive.FamilyMirror(mirror)
    init { com.hushos.app.data.drive.StandingNoes.load(context) }
    /* What the server said of single items since: noted also as this vault closes, for as long as the account is here. */
    internal val said = com.hushos.app.data.drive.ItemsSaid(mirror.unbound, api.session) { com.hushos.app.data.drive.CopiesHere.any(context) }
    /* Family folders let go of whose sealed rows or small pictures couldn't be deleted yet (`rowsGone`). Under `familyCopiesLock`. */
    internal val rowsOwed = HashSet<String>()
    @Volatile internal var catalogueState: CatalogueState = CatalogueState.IDLE
        set(value) {
            val was = field
            field = value
            // What changed while it couldn't be asked is known to nobody.
            if (value == CatalogueState.READY && was != value) photos.news.everything()
        }
    /* How often the drive had been refused (`Mirror.refusals`) when the catalogue was built: another number since, and it is of a drive that is gone. */
    @Volatile internal var catalogueUnder = -1
    /* A build of the catalogue ended without one, and the feed hasn't been read to its head since. */
    @Volatile internal var buildFailed = false
    /* The catalogue holds the whole drive as of its cursor: not one built from a mirror cut off mid-refill. */
    @Volatile internal var catalogueWhole = false
        set(value) {
            val was = field
            field = value
            if (value && !was) photos.news.everything()
        }
    /* What this vault holds for Photos (data/photos). */
    internal val photos = com.hushos.app.data.photos.PhotosHere()
    /* The most a rotation request's body weighs here (`rotationParts`); tests lower it to send each node alone. */
    internal var rotationPartBytes = ROTATION_REQUEST_BYTES
    /*
     * Set while the catalogue holds everything the feed brought, read to its head in this session: null from the moment a
     * page brings a change until that is filed, and another object after each filing, so a list read across one is told.
     */
    @Volatile internal var catalogueFiled: Any? = null
    /* Rows the feed brought that couldn't be read back to be filed (`missed`), by id, each as it came but for its envelopes: asked for again by the next sync. */
    internal val rowsMissed = ConcurrentHashMap<String, NodeView>()
    /* The most rows of a sync held in full until they are filed: an ordinary one never reads back what it just had. */
    internal var syncInFull = 2_000
    /* The feed was read to its head once in this session. What came since may not be filed yet (`catalogueFiled`). */
    @Volatile internal var cataloguePulled = false
    /* When the last pull that reached the feed's head began (`ItemsSaid.now`). */
    @Volatile internal var pulledSince = 0L
    /* Batches of the Trash the server was asked to empty, and times it said otherwise (`trashMoved`): the catalogue still has what went until a pull begun after that is filed. */
    internal val emptyings = java.util.concurrent.atomic.AtomicInteger()
    /* Where this vault's catalogue stands in the feed: its own, since other vaults in this process share the mirror. */
    @Volatile internal var catalogueCursor = 0
    /* The mirror generation that cursor was taken under (Mirror.FeedState): 0, none, until the catalogue is built. */
    @Volatile internal var catalogueGeneration = 0L
    /* What the catalogue held before a rebuild that hasn't succeeded yet (Catalogue.kt, rebuildCatalogue): Files is owed the difference. */
    @Volatile internal var owedFiled: Map<String, Pair<String, Int?>>? = null
    /*
     * What a write's preflight sync filed (requireAtHead) that the screens haven't redrawn yet, each with the stamp it was
     * filed under (`owedStamps`), so an acknowledgement (Catalogue.kt, redrawn) never takes one filed again since.
     */
    internal val owedTouched = ConcurrentHashMap<String, Long>()
    internal val owedStamps = java.util.concurrent.atomic.AtomicLong()
    /* One sync or build at a time; the maps below are read from many threads while one of them writes. */
    internal val syncLock = Any()
    internal val catalogueChildren = ConcurrentHashMap<String, MutableSet<String>>()
    /*
     * Rows the mirror keeps that the catalogue couldn't place (what was inside a folder deleted for good, until its own
     * tombstones; what waits for a folder on a later page), with the folders they wait for.
     */
    @Volatile internal var catalogueHeldBack: Set<String> = emptySet()
    /*
     * What this vault's catalogue knows was deleted for good: the mirror's `purged` as it was built, and every tombstone
     * filed since. Not the mirror's as it is now, which another vault may have moved on.
     */
    internal val cataloguePurged: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /* Where each row of the own drive was last seen, from its own rows alone (`parents` holds shares' too, whose ids their server picks). */
    internal val catalogueParents = ConcurrentHashMap<String, String>()
    /*
     * The device's own copy of the tree, read before the feed is pulled, until the build puts the whole tree in place
     * (Catalogue.kt, openFromDevice): the folders whose chain and children opened from it, which list meanwhile; the rows
     * opened from it, which the build doesn't open again when the feed left them as they were; and Recent's rows picked from it.
     * Held while rows open from it and while the build puts the whole tree in their place.
     */
    @Volatile internal var catalogueDevice: com.hushos.app.data.drive.DeviceTree? = null
    internal val catalogueAnswers: MutableSet<String> = ConcurrentHashMap.newKeySet()
    internal val catalogueEarly: MutableSet<String> = ConcurrentHashMap.newKeySet()
    @Volatile internal var catalogueRecent: com.hushos.app.data.drive.RecentCut? = null
    /* Fair, so a folder asked for while Recent's rows open takes the next turn between their parts (openRecentFromDevice). */
    internal val earlyLock = java.util.concurrent.locks.ReentrantLock(true)
    /*
     * Held by every batch of rows the catalogue opens, from its plan to its filing (Batch.kt), and by a rotation from its first
     * staged key to its last commit (`rotate`), so neither ever meets the other's keys half changed. Taken after `syncLock`
     * and `earlyLock`, before the vault's own lock.
     */
    internal val openTurn = Any()
    /* Grants key changes listed that the ledger didn't hold, by id, with when this device first met each (Rotation.kt); the clock is the tests'. */
    internal val unknownGrants = ConcurrentHashMap<String, Long>()
    internal var grantClock: () -> Long = System::currentTimeMillis
    /* Rows were opened from the device's copy, and whether this vault's feed has been read to its head and filed since (requireAtHead). */
    @Volatile internal var earlyOpened = false
    /* As `catalogueUnder`, for those rows. */
    @Volatile internal var earlyUnder = -1
    @Volatile internal var earlyAtHead = false
    /* Tests: runs as a build is about to put the whole tree in place of what opened early (an early open landing there). */
    internal var beforeHandoff: (() -> Unit)? = null
    /* Tests: runs in the handoff once each row's parent was read, before the index is put in place. */
    internal var whileHandingOff: (() -> Unit)? = null

    /* The drive a refusal took out of this vault (`dropDrive`), by its id alone: what lands of it late goes too. */
    @Volatile private var droppedDrive: String? = null
    /* A refused drive the disk didn't let go of, with `Mirror.forgets` as it was: tried again before the copy is read (`refusedCopyGone`). */
    @Volatile private var refusedCopy: Triple<String?, Exception, Int>? = null
    /* Told once a refusal took the drive out of this vault, with its id and its items': the screens let go of its rows. */
    @Volatile internal var onDriveRefused: ((workspaceId: String, items: Set<String>) -> Unit)? = null

    /*
     * Every write of this vault: the top-level `writing` (VaultFamilies.kt), after `requireAtHead` for the outermost one, so
     * no write takes a key or a place from a row opened from the device's copy before the feed was read to its head.
     */
    internal fun <T> writing(body: () -> T): T {
        if (WriteIntent.current.get() == null) requireAtHead()
        return com.hushos.app.data.vault.writing(body)
    }
    /* Each family folder's index for search and Recent, by lowercase workspace (AreaIndex.kt); one build or pull at a time. */
    internal val areaIndexes = ConcurrentHashMap<String, com.hushos.app.data.drive.AreaIndex>()
    internal val areaIndexLock = Any()
    /* Node keys and rows by (workspace, node): a share's keys never answer for this account's own nodes (NodeCache). */
    internal val nodes = NodeCache { workspace?.workspaceId }
    /*
     * Nodes a rotation on this device re-keyed whose subtree it hasn't finished, by workspace and node: the epoch the
     * server applied, and the key before it, which children the walk hasn't reached are still wrapped under. Kept from
     * the moment the server applies a batch until that rotation ends, so a retry (or a listing meanwhile) opens what is left.
     */
    internal val rotatedKeys = java.util.concurrent.ConcurrentHashMap<Pair<String, String>, RotatedKey>()
    /* What moves and renames replaced, still to be looked at (Kept.kt): what each drive's feed said last, by lowercase workspace, and how far the passes are. */
    internal val keptSaid = ConcurrentHashMap<String, KeptSaid>()
    internal val keptWalks = ConcurrentHashMap<String, KeptWalk>()
    internal val keptRunning: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /*
     * What key changes replaced in family folders (Replaced.kt): where the next pass goes on, how often each item was put right here,
     * and the folders where only files are left to ask, at the change number of each: not over a connection that costs the person.
     */
    internal val replacedWalks = ConcurrentHashMap<String, ReplacedWalk>()
    /* When what this phone can open there was last found to be as it was. */
    internal val replacedProbed = ConcurrentHashMap<String, Long>()
    internal val replacedTries = ConcurrentHashMap<String, Int>()
    internal val replacedCostly = ConcurrentHashMap<String, Int>()
    internal var filesCost: () -> Boolean = { context.getSystemService(android.net.ConnectivityManager::class.java)?.isActiveNetworkMetered ?: false }
    /* What a look on this phone found nothing opens (Looks.kt), by lowercase workspace and node: the change number each had then. */
    internal val shutHere = ConcurrentHashMap<String, ULong>()
    /* How a walk rests when the server has had too many looks; tests set it. */
    internal var lookRest: (Long) -> Unit = Thread::sleep
    /* What the passes take the time from; tests set it. */
    internal var keptNow: () -> Long = System::currentTimeMillis
    /* How long a key change rests when the server has answered too many questions about what is kept. */
    internal var keptRest = 10_000L
    /* The identity in use and the earlier ones, opened once and kept until forgotten (see OpenedIdentities). */
    private val ownIdentities = OpenedIdentities(
        open = {
            openOwnIdentity(api.session.userId, unlockAccount(), marks(),
                served = { Auth.identity(context, api.session) },
                store = { Auth.upgradeIdentity(context, it, api.session) },
                upgraded = { ShareSeals.of(context).lastPass = 0L },
            )
        },
        // Each opened under the account key, which proves it is this account's own, not one the server added.
        history = {
            val accountKey = unlockAccount()
            Auth.identityHistory(context, api.session).map { EarlierIdentity(it, runCatching { ownIdentityOpen(api.session.userId, accountKey, it) }) }.reversed()
        },
    )
    /* Files sent through a link whose sizes were proven, and those the server was asked to take in without saying what came of it, by object (VaultTakingIn.kt). */
    internal val sentProven: MutableSet<String> = ConcurrentHashMap.newKeySet()
    internal val sentAsked = ConcurrentHashMap<String, TakenAsk>()
    /* The settings key, opened under the account key once the server served it (or this device made it). */
    private var settingsKey: ByteArray? by Held(null)
    /* The envelope `settingsKey` came out of, as the server keeps it: kept beside the rollback marks. */
    private var settingsKeyEnvelope: com.hushos.core.SettingsKeyEnvelope? = null
    /* Lookups kept for display, people found changed, the trust generation, the tests' hooks (ContactTrust.kt). */
    val memory = TrustMemory()

    /* The area ledger: this session's families, their chains and the family folders' keys (FamilySync, VaultFamilies.kt). */
    internal val areaLedger = com.hushos.core.AreaLedger()
    /*
     * The key epoch a new node is made at (packages/db/src/drive.ts: allocateKeyEpochs, epochWasAllocated). This account's
     * own drive is personal, and a personal drive hands out 1 to n to anyone and takes any epoch to LOW_EPOCH_MAX, raising
     * its counter to cover it: asked for one, it always answered 1. So a node there is made at 1 without asking, and what is
     * sealed and sent is exactly what it was, one round trip fewer. Two nodes may share an epoch: each context binds its own
     * id. Anywhere else (a family folder, a share) the epoch is the server's, asked for just before the node is made, as
     * before: one held ahead could predate a key change another device has started.
     */
    private fun newEpoch(ws: String, family: Boolean): ULong =
        if (!family && ws.equals(workspace?.workspaceId, ignoreCase = true) && !isFamilyWorkspace(ws)) OWN_DRIVE_EPOCH else api.allocateEpoch(ws)
    /* Those asked for what the server then had no room for (UnusedNumbers). */
    private val unusedNumbers = com.hushos.app.data.transfers.UnusedNumbers()
    /*
     * This session's family state, shared with every other vault of the session in this process (FamilySessions): the
     * Files app's and each transfer job's see the same proofs, holds, invalidations and end as this one.
     */
    internal val familyState: FamilySessionState = FamilySessions.of(api.session)
    /* Each family folder route 25 named this session, lowercase, to its family: never opened under a personal key. */
    internal val familyAreas: ConcurrentHashMap<String, String> get() = familyState.areas
    /*
     * The write barrier's hold, apart from familyAreas: the folders an accepted member list names before route 25 proved
     * them (a guard that can't be stored stops writes into them). Never makes a workspace a family folder: a member list
     * naming a share's workspace (or any other) only holds that family's writes while its guard is owed. Every family that
     * named it, so a first roster's word never keeps another family's barrier off it.
     */
    internal val familyHeld: ConcurrentHashMap<String, MutableSet<String>> get() = familyState.held
    /* Every family folder node this session opened, to its workspace: listed there again after its family let go of it (the core then refuses). */
    internal val familyNodes = ConcurrentHashMap<String, String>()
    /*
     * Each family folder's invalidation, lowercase workspace to a count and the family's words: moved by every forget (a
     * removal, a fork, a refusal). A download or a listing begun before it never keeps, writes or shows what it opened.
     */
    internal val familyEpochs: ConcurrentHashMap<String, Pair<Long, String>> get() = familyState.epochs
    internal val familyCopyEpochs: ConcurrentHashMap<String, Long> get() = familyState.copyEpochs
    /* Held while a forget deletes family copies or the session ends, and while a download makes its folder, writes or keeps its file. */
    internal val familyCopiesLock: Any get() = FamilyCopies.LOCK
    /* Set once this vault's session ended (close, by this vault or another of the session): nothing it downloads is written after. */
    internal val closed: Boolean get() = familyState.closed
    /* It holds nothing any more because the app was locked, not because its session ended. */
    internal val locked: Boolean get() = familyState.locked
    /* Tells whoever this vault serves that its session ended, whoever ended it (at once, if it has already): on that thread, so it only passes it on. */
    @Volatile internal var onEnded: (() -> Unit)? = null
        private set
    internal fun whenEnded(tell: () -> Unit) { onEnded = tell; if (closed) tell() }
    /* Refuses once the session ended: an error, never an answer that reads as nothing here or gone. */
    internal fun standing() { if (closed) throw SessionEnded() }
    /* What a call opened, put where it is held: refused once the session ended, and let go of when it ended as it was put there. */
    internal fun <T> holding(put: () -> T): T {
        standing()
        return put().also { if (closed) { letGo(); throw SessionEnded() } }
    }
    /* What this phone keeps of its family folders' lists, for as long as this vault's session lasts (made with the vault). */
    internal val familyShares = com.hushos.app.data.families.FamilySharesStore.of(context, familyState::listsEnded) { !closed }
    internal val linksSeen = com.hushos.app.data.drive.LinksSeen.of(context) { !closed }
    /* Families with a guard owed (an acceptance's, in any vault of the session): nothing is written into them meanwhile (the write barrier). */
    internal val familyGuardOwed: Set<String> get() = familyState.guardDebts.filterValues { it.isNotEmpty() }.keys
    internal val familyGuardDebts: java.util.concurrent.ConcurrentHashMap<String, MutableSet<GuardDebt>> get() = familyState.guardDebts
    /* Tests: whether the family guard can be written (a full disk when not), and a stop right after each write, as a crash would. */
    internal var familyGuardWrites: () -> Boolean = { true }

    /* How long a write waits for a check of its family to store its guard, before it is refused as late (awaitingGuards); a test's may be shorter. */
    internal var guardWaitMs: Long
        get() = familyState.guardWaitMs
        set(value) { familyState.guardWaitMs = value }
    internal var afterFamilyGuard: (() -> Unit)? = null
    /* Tests: runs right after the ledger opened a family node's key, before it is kept (a forget landing there). */
    internal var afterFamilyOpen: (() -> Unit)? = null
    /* Tests: between the check that a family's folder stands and its ledger opening a row, under the lock. */
    internal var whileLedgerOpens: (() -> Unit)? = null
    /* Tests: runs right before a row opened by a share's or this account's keys is kept (a family's proof landing there). */
    internal var beforeKept: ((workspaceId: String) -> Unit)? = null
    /* Tests: runs while a batch of rows opens outside the lock, before it is filed (Batch.kt; a listing landing meanwhile). */
    internal var whileBatchOpens: (() -> Unit)? = null
    /* Tests: runs once a kept file came down, before it is recorded (a removal landing there). */
    internal var beforeKeptRecorded: (() -> Unit)? = null
    /* Tests: runs as a write reaches its final gate, before it is checked (a sync proving the folder meanwhile). */
    internal var beforeWriteGate: ((workspaceId: String) -> Unit)? = null
    /* Ids whose copies a family's proof deleted (VaultFamilies.purgeShareCopies): the screens drop them (drainFamilyPurged). */
    internal val familyPurged: MutableSet<String> get() = familyState.purged
    /* The family guard (FamilyGuard.kt), sealed under the settings key as the contact guard is. */
    internal val familyGuard: FamilyGuardStore
        get() = FamilyGuardStore.of(context, api.session, familyGuardWrites) { kept, create -> marksKey(kept, create, served = null) }
    /*
     * The family sync that last synced through this vault (it registers itself on every sync, iOS's familyJudge): what a
     * family folder's write asks for the form a record is signed again with. Never made here for a write, so a job's or
     * the Files app's vault, which syncs no family, judges nothing and writes nothing into a family folder.
     */
    @Volatile internal var familyJudge: FamilySync? = null
    /* This session's family sync: one per vault, so one per session in this process. */
    val families: FamilySync by lazy { FamilySync(this) }
    /* The `backup` record: where this account's devices back photos up to, and who may see them there. */
    val backup: Backup by lazy { Backup(this) }
    /*
     * A transfer job's own family sync (FamilyUploads): it accepts the family into this vault's ledger as the app's does,
     * but never sweeps family copies (the app's are not its to judge). Only a job's vault takes this one.
     */
    internal val jobFamilies: FamilySync by lazy { FamilySync(this, sweeps = false) }
    /* The upload ledger's generation this vault was made in: once the account is wiped, its uploads add nothing to the ledger. */
    internal val ledgerGeneration: Long = mirror.accountGeneration!!

    /*
     * The contact guard (ContactGuard.kt), sealed under the settings key as the rollback marks find theirs: the envelope
     * kept beside the record when it opens under the account key, else this process's, else the server's. None to be
     * had (no account key, nothing served) leaves the guard unreadable, never empty.
     */
    internal val guard: ContactGuard
        get() = memory.guard ?: ContactGuard.of(context, api.session) { kept -> marksKey(kept, create = false, served = null) }
    private val indexFile = File(context.filesDir, PARENTS)
    internal val parents: ConcurrentHashMap<String, String> = familyState.places {
        ConcurrentHashMap<String, String>().also { map ->
            // Read and written piece by piece, not as one text: a large drive's is megabytes. One that ends too early is none: kept as a
            // part, it would be written back in place of a whole one.
            runCatching {
                android.util.JsonReader(indexFile.bufferedReader()).use { json ->
                    json.beginObject()
                    while (json.hasNext()) map[json.nextName()] = familyState.alike.of(json.nextString())
                    json.endObject()
                }
            }.onFailure { map.clear() }
        }
    }

    init {
        api.onBadSignature = { forgetIdentity() }
        api.calls.ear = said
        // Every write's last word, right before it is sent, wherever it began (the app, the Files app, a worker).
        api.beforeWrite = { finalWriteGate(it) }
        // A job's process may start without the app's: the folders this account's device records kept as family folders
        // are family folders here too, before any sync of this process proves them again.
        seedFamilyAreas()
    }

    companion object {
        /* The node-to-parent index, and the one being written. */
        const val PARENTS = "files-parents.json"
        const val PARENTS_NEXT = "files-parents.json.next"

        fun fromShared(context: Context): Vault? = Shared.session(context)?.let { of(context, it) }

        /* Asks for what is shared with an account (listShares), one after another in this process. */
        private val sharesAsked = java.util.concurrent.atomic.AtomicInteger()

        /*
         * The vault of `session`, or null when the account was wiped since that snapshot was read. Throws AppLocked while the app is
         * locked: an account is signed in, and nothing of it opens.
         */
        fun of(context: Context, session: Shared.Session): Vault? = try {
            com.hushos.app.data.account.AppLock.requireOpen(context)
            Vault(context, DriveApi(session))
        } catch (_: NotAuthenticated) {
            null
        }

        /* How long one settings read serves the readers that only look (settingsToLook): one open, one family sync. */
        const val SETTINGS_REUSE_MS = 10_000L
        const val SETTINGS_ASKS = 4

        /* A new node's key epoch in this account's own drive (newEpoch). */
        const val OWN_DRIVE_EPOCH: ULong = 1uL
    }

    /* Tests: each time the index of where rows sit is written. */
    internal var indexWritten: (() -> Unit)? = null

    /*
     * Written only while the account it is of is still on the phone, as the mirror is: a wipe deletes it after or not at all. Beside the
     * one there and then put in its place: a vault made meanwhile (the Files app's, a job's) reads the one before, whole.
     */
    private fun saveIndex() {
        runCatching {
            Reservations.whileAccount(ledgerGeneration) {
                // One at a time: every vault of the session writes this one.
                synchronized(parents) {
                    val next = File(context.filesDir, PARENTS_NEXT)
                    android.util.JsonWriter(next.bufferedWriter()).use { json ->
                        json.beginObject()
                        for ((id, parent) in parents) json.name(id).value(parent)
                        json.endObject()
                    }
                    check(next.renameTo(indexFile)) { "The index couldn't be put in place." }
                }
            }
        }
        indexWritten?.invoke()
    }

    /* Ids no longer this device's to remember where they sit (a family folder forgotten): out of the index on disk too. */
    internal fun forgetParents(ids: Collection<String>) {
        if (ids.isEmpty()) return
        ids.forEach { parents.remove(it) }
        saveIndex()
    }

    /* Many at once, the index written once. */
    internal fun rememberParents(found: Map<String, String>) {
        if (found.isEmpty()) return
        parents.putAll(found)
        saveIndex()
    }

    internal fun rememberParent(id: String, parent: String) {
        if (parents[id] == parent) return
        parents[id] = parent
        saveIndex()
    }

    /* Never from what the phone remembers now once this session ended: that may be the next person's. */
    internal fun unlockAccount(): ByteArray = unlockedKey().bytes

    private fun unlockedKey(): com.hushos.app.data.account.AccountKey {
        accountKey?.let { return it }
        val device = Shared.device(context) ?: throw NotAuthenticated()
        // The version it names is sealed with the key: no other one opens it.
        return com.hushos.app.data.account.AccountKey(deviceRestore(device.bundle, device.deviceKey), device.bundle.keyVersion).also { accountKey = it }
    }

    /*
     * The app's own vault opens the drive from the workspace saved on the phone (loadSavedWorkspace) and asks the server
     * after (refreshWorkspace), so nothing read at its start waits on that request. The Files app's and the jobs' ask first.
     */
    @Volatile var savedWorkspaceFirst = false
    /* Whether `workspace` is the server's as asked in this vault's life, not only the copy saved on the phone. */
    @Volatile internal var workspaceConfirmed = false

    @Synchronized
    fun loadWorkspace(): WorkspaceView {
        workspace?.let { return it }
        if (savedWorkspaceFirst) loadSavedWorkspace()?.let { return it }
        // Kept sealed in the mirror, so a start without network still opens the drive.
        val key = "workspace:${api.session.userId}"
        var served = false
        val since = mirror.refusals
        val json = try {
            askingWorkspace().also { keepDocument(key, it.toString(), since); served = true; refusedCopy = null }
        } catch (error: Unreachable) {
            savedCopy()?.let { JSONObject(it) } ?: throw error
        } catch (error: Exception) {
            // Nothing is drawn from a vault without a workspace: only the disk has a copy to let go of.
            if (refusesDrive(error)) forgetRefused(null, error)
            throw error
        }
        var view = api.workspace(json)
        val grant = view.grant ?: throw ApiError(404, "No workspace grant")
        val wsKey = workspaceOpen(api.session.userId, unlockAccount(), grant.grant)
        workspaceKey = wsKey
        // Never opened on any device: the top folder is made here, once, for the app, the Files app and the queue alike.
        if (view.root == null) {
            val parentEpoch = grant.grant.workspaceKeyVersion
            val ws = view.workspaceId
            view = ensureRoot(view, parentEpoch, api, seal = { id, epoch, parentKeyEpoch ->
                val key = randomBytes(32u)
                val wrapped = nodeWrap(NodeKeyContext(ws, id, ws, parentKeyEpoch, epoch), wsKey, key)
                val sealed = metadataSeal(MetadataContext(ws, id, 1uL), key, NodeMetadata(ROOT_NAME, null, null, null, emptyMap()))
                SealedRoot(base64urlEncode(wrapped), base64urlEncode(sealed), signMetadata(ws, id, NodeKind.FOLDER, 1uL, sealed))
            })
            try {
                keepDocument(key, askingWorkspace().toString(), since)
            } catch (error: Exception) {
                // Kept for the next start only: any other failure leaves that to the next read.
                if (refusesDrive(error)) { forgetRefused(null, error); throw error }
            }
        }
        workspace = view
        workspaceConfirmed = served
        return view
    }

    /* The server's workspace in place of a copy saved on the phone (requireAtHead); throws when it can't be had. */
    internal fun confirmWorkspace() {
        if (workspace == null) loadWorkspace()
        if (!workspaceConfirmed) refreshWorkspace()
        if (!workspaceConfirmed) throw IllegalStateException("HushOS sent a workspace this phone couldn’t open.")
    }

    /*
     * The workspace as this phone saved it, opened without asking the server, so the drive's first rows wait on nothing from
     * the network (docs/fast-open-design.md, rule 1); `refreshWorkspace` asks the server after. Null when none is saved, it
     * has no top folder yet, or it doesn't open (the account's key changed since): then `loadWorkspace` asks the server first.
     */
    @Synchronized
    fun loadSavedWorkspace(): WorkspaceView? {
        workspace?.let { return it }
        val json = savedCopy() ?: return null
        val view = runCatching { api.workspace(JSONObject(json)) }.getOrNull() ?: return null
        if (view.root == null) return null
        val grant = view.grant ?: return null
        workspaceKey = runCatching { workspaceOpen(api.session.userId, unlockAccount(), grant.grant) }.getOrNull() ?: return null
        workspace = view
        return view
    }

    /*
     * The server's workspace after the saved one opened the drive: kept for the next start, and taken in here (a key the
     * account's own change re-wrapped, the newest change number). Kept as it was if the server's has no top folder or its
     * key doesn't open. Throws as the request does; a refusal takes the drive out of here first (`letGoOfRefused`).
     */
    fun refreshWorkspace() {
        val since = mirror.refusals
        val json = askingDrive(null) { askingWorkspace() }
        synchronized(this) {
            val view = api.workspace(json)
            if (view.root == null) return
            val grant = view.grant ?: return
            val key = runCatching { workspaceOpen(api.session.userId, unlockAccount(), grant.grant) }.getOrNull() ?: return
            // The account left the phone while this was asked (a sign-out's wipe): nothing of it is kept, nor taken in.
            if (!keepDocument("workspace:${api.session.userId}", json.toString(), since)) return
            // Another workspace than the one this drive opened from is the next start's: the tree on screen is this one's.
            if (workspace?.workspaceId?.equals(view.workspaceId, ignoreCase = true) == false) return
            workspaceKey = key
            workspace = view
            workspaceConfirmed = true
        }
    }

    /*
     * A sealed document of this account kept in the mirror, only while the account is still on the phone (Mirror.write): a
     * wipe (sign-out, the device removed) after the request it answers keeps nothing of it. False when the account left.
     */
    internal fun keepDocument(key: String, json: String, since: Int? = null): Boolean = try {
        mirror.putDocument(key, json, since)
        true
    } catch (_: NotAuthenticated) {
        false
    }

    /* The server's workspace. One served without a key for this account isn't this account's: refused, and never kept. */
    internal fun askingWorkspace(): JSONObject = ofDrive { api.workspaceJson().also { if (it.isNull("grant")) throw DriveRefused() } }

    /* What `ask` asks of this account's drive (`workspaceId`, null for whichever it has): a refusal lets go of the drive here, then throws. */
    internal fun <T> askingDrive(workspaceId: String?, ask: () -> T): T = try {
        ask()
    } catch (error: Exception) {
        if (!refusesDrive(error)) throw error
        throw DriveRefused().also { letGoOfRefused(workspaceId, it) }
    }

    /*
     * The server refused this account's drive: the copy kept here goes off the disk, then out of this vault, then off the
     * screens. Left on disk, the next build, or the next start without a network, would show it again. The disk first, in one
     * step, so a process stopped in between starts without it. Files kept on this phone aren't of this copy: they go by their
     * own rules (`keptGone`). Never called holding this vault's own lock (`dropDrive`). Heard as the session ended, it takes
     * nothing: the copy is the next session's by then, which asks for itself.
     */
    private fun letGoOfRefused(workspaceId: String?, because: Exception) {
        standing()
        forgetRefused(workspaceId, because)
        dropDrive(workspaceId)
    }

    private fun forgetRefused(workspaceId: String?, because: Exception) {
        refusedCopy = Triple(workspaceId, because, mirror.forgets)
        refusedCopyGone()
    }

    /* Whether nothing is left on disk of a drive the server refused, tried again here when the disk failed. */
    internal fun refusedCopyGone(): Boolean {
        val (workspaceId, because, heard) = refusedCopy ?: return true
        // Another vault of this app took it since: what is there is a newer copy.
        if (mirror.forgets != heard) return true.also { refusedCopy = null }
        try {
            mirror.forgetDrive(workspaceId, "workspace:${api.session.userId}", because, thumbnails)
        } catch (_: NotAuthenticated) {
            // The account left the phone, and its whole mirror with it.
        } catch (error: android.database.SQLException) {
            android.util.Log.w("HushOSSync", "a refused drive is still on disk: ${error.javaClass.name}")
            return false
        }
        refusedCopy = null
        return true
    }

    /* The workspace as kept on this phone; none while a refused one couldn't be taken off the disk. */
    private fun savedCopy(): String? = if (refusedCopyGone()) mirror.document("workspace:${api.session.userId}") else null

    /*
     * The drive (`refused`, null for whichever this vault holds) out of memory: its workspace and key, every row and key of
     * it, and the catalogue. A build or a sync under way files nothing more to answer from (`unlessRefused`). Under the locks
     * rows open and are put in place under, in their order, so none is half let go of. Files and the pickers read its folders
     * again, and the screens are told.
     */
    internal fun dropDrive(refused: String? = null) {
        val items = HashSet<String>()
        var folders: Collection<String> = emptyList()
        var top: String? = null
        var held = false
        val drive = earlyLock.withLock {
            synchronized(this) {
                synchronized(familyCopiesLock) {
                    val id = workspace?.workspaceId ?: droppedDrive ?: return
                    if (refused != null && !id.equals(refused, ignoreCase = true)) return
                    held = workspace != null
                    top = workspace?.root?.id
                    folders = catalogueChildren.keys.toList()
                    items.addAll(folders)
                    items.addAll(catalogueParents.keys)
                    items.addAll(nodes.forgetWorkspace(id))
                    droppedDrive = id
                    workspace = null
                    workspaceKey = null
                    workspaceConfirmed = false
                    catalogueState = CatalogueState.FAILED
                    // Nothing was served by this drive any more: a row missing here never reads as one that is gone.
                    catalogueFiled = null
                    cataloguePulled = false
                    catalogueCursor = 0
                    catalogueGeneration = 0L
                    catalogueChildren.clear()
                    catalogueParents.clear()
                    cataloguePurged.clear()
                    catalogueHeldBack = emptySet()
                    catalogueDevice = null
                    catalogueRecent = null
                    catalogueAnswers.clear()
                    catalogueEarly.clear()
                    earlyOpened = false
                    earlyAtHead = false
                    owedFiled = null
                    owedTouched.clear()
                    id
                }
            }
        }
        photos.news.everything()
        // Refused again with nothing of it left here (each sync asks): nobody has anything to let go of.
        if (!held && items.isEmpty()) return
        FilesRoots.foldersChanged(context, folders, top)
        onDriveRefused?.invoke(drive, items)
    }

    val rootId: String get() = loadWorkspace().root?.id ?: throw NotFound("This drive has no root yet.")
    fun workspaceKey(): ByteArray { loadWorkspace(); return workspaceKey ?: throw ApiError(500, "Workspace not opened") }
    val workspaceId: String get() = loadWorkspace().workspaceId

    /* Whether `folder` is `ancestor` itself or lies below it, as far as the tree has been opened. */
    fun descends(folder: String, ancestor: String): Boolean {
        var cursor: String? = folder
        var steps = 0
        while (cursor != null && steps < 256) {
            if (cursor == ancestor) return true
            cursor = nodes.find(cursor)?.node?.parentId ?: parents[cursor]
            steps++
        }
        return false
    }

    /*
     * The identity's private keys, opened once under the account key (see openOwnIdentity): a version 1 identity is
     * upgraded to version 2 here, before anything is signed with it, since the server refuses signed writes from a
     * version 1 identity. One served as current with a lower key version than this device already opened, or in its
     * version 1 form once this device has seen version 2, is refused. After this device's own upgrade the re-seal pass
     * runs at the next Drive open, to seal the ledger's older shares again where pins allow.
     */
    internal fun identityKeys(): IdentityKeys = ownIdentities.current()

    /* The same as the server has it now: replaced on another device, the one in use is forgotten and the served one opened. */
    internal fun servedIdentityKeys(): IdentityKeys = ownIdentities.current(Auth.identity(context, api.session))

    private fun forgetIdentity() = ownIdentities.forget()

    /* Whether this vault, which lasts one unlock, has asked about the larger keys. */
    private val askedForLarger = java.util.concurrent.atomic.AtomicBoolean()

    /*
     * The account moved to version 3 keys where the server takes them (largerIdentity): called by the app's own screens alone,
     * while they are in front, and tried once an unlock, whatever comes of it. The Files app and the jobs, whose vaults are
     * their own, use what is stored. The keys in use stay in use until the others take their place, with the ones before them.
     * True when other keys are in use now. What fails says nothing: the account does all it did.
     */
    fun moveToLargerKeys(): Boolean {
        val from = ownIdentities.now()
        if (from.keys.identityVersion != 2u || !askedForLarger.compareAndSet(false, true)) return false
        val session = api.session
        val stands = { if (closed || Shared.session(context)?.token != session.token) throw SessionEnded() }
        val key = unlockedKey()
        val (next, earlier) = try {
            val next = largerIdentity(session.userId, key, marks(), from,
                takes = { Auth.takesLargerKeys(session.origin) },
                store = { Auth.upgradeIdentityToV3(context, it, key.version, session) },
                served = { Auth.identity(context, session) },
                stands = stands,
            ) ?: return false
            // With the ones before them, which what is under way may need: read now rather than by whoever asks next.
            val earlier = runCatching { Auth.identityHistory(context, session).map { ownIdentityOpen(session.userId, key.bytes, it) }.reversed() }
                .onFailure { if (it.endsSession()) throw it }.getOrNull()
            // And once more, since another vault may have opened newer ones while the history came.
            marks().checkIdentity(session.userId, next.keys.keyVersion, next.keys.identityVersion)
            next to earlier
        } catch (error: Exception) {
            // This phone has seen newer keys than those in use, kept in its record or not.
            if (error is com.hushos.app.data.account.IdentityRolledBack || error is com.hushos.app.data.account.MarksUnsaved ||
                error is com.hushos.app.data.account.MarksUnreadable) ownIdentities.forget(from)
            throw error
        }
        stands()
        // Not taken where what was open was forgotten meanwhile: whoever needs the keys then opens the ones served.
        ownIdentities.replace(from, next, earlier)
        // What this account shared is sealed again by the new keys. A pass under way with the ones before doesn't settle it (resealDue).
        ShareSeals.of(context).lastPass = 0L
        return true
    }

    internal fun identities(strict: Boolean = false): List<IdentityKeys> = ownIdentities.all(strict)

    /*
     * The signing keys this device trusts and for whom: its own (the current one, and the earlier ones as retired) and
     * every checked contact's. Throws when any of it can't load (the history, the settings, settings refused as rolled
     * back): the caller shows every record as unchecked, and a rotation or copy stops, never treating it as clean.
     */
    fun trust(): Trust {
        val all = identities(strict = true)
        // Every pin as this phone's guard allows (2.8): read under the guard's turn, acts left pending settled first.
        return Trust.of(api.session.userId, base64urlDecode(all[0].signingPublicKey), all.drop(1).map { base64urlDecode(it.signingPublicKey) }, effectivePins())
    }

    /* The trust set for a write that re-signs what it copies or rotates: without it nothing is locked again. */
    internal fun trustForWrite(again: Boolean = false): Trust = try {
        trust()
    } catch (error: NotAuthenticated) {
        throw error
    } catch (error: SessionEnded) {
        // Locked or signed out meanwhile: no word about whom to trust.
        throw error
    } catch (error: Unreachable) {
        throw error
    } catch (error: Exception) {
        throw TrustUnavailable(error, again)
    }

    /*
     * The writer's signature over a metadata envelope (docs/integrity-design.md, section 2): every write that sets one
     * sends it. `prior` is set when the envelope re-seals a record that existed before (a copy, a rotation): its
     * verdict as it was. Only a verified record is signed with the ordinary statement; anything else is re-sealed, so
     * re-locking never vouches for who wrote it. A record that could not be checked is not re-signed at all.
     */
    internal fun signMetadata(workspaceId: String, nodeId: String, kind: NodeKind, metadataVersion: ULong, envelope: ByteArray, prior: Integrity? = null): String =
        base64urlEncode(metadataSignature(identityKeys().signingSeed, MetadataStatement(workspaceId, nodeId, kind, metadataVersion), envelope, prior))

    /* The writer's signature over a content-key envelope, in the suite of the object it opens; `prior` as for metadata. */
    internal fun signVersion(workspaceId: String, nodeId: String, versionId: String, objectId: String, suite: UInt, envelope: ByteArray, prior: Integrity? = null): String =
        base64urlEncode(versionSignature(identityKeys().signingSeed, VersionStatement(workspaceId, nodeId, versionId, objectId, suite), envelope, prior))

    /* A copy's signature over its new metadata envelope, by where it came from (Prior). */
    internal fun signCopiedMetadata(workspaceId: String, nodeId: String, kind: NodeKind, envelope: ByteArray, copy: Prior): String =
        base64urlEncode(copyMetadataSignature(identityKeys().signingSeed, MetadataStatement(workspaceId, nodeId, kind, 1uL), envelope, copy))

    /* A copy's signature over its new content-key envelope. */
    internal fun signCopiedVersion(workspaceId: String, nodeId: String, versionId: String, objectId: String, suite: UInt, envelope: ByteArray, copy: Prior): String =
        base64urlEncode(copyVersionSignature(identityKeys().signingSeed, VersionStatement(workspaceId, nodeId, versionId, objectId, suite), envelope, copy))

    /* The links the owner made for this item. */
    fun links(item: Opened): List<LinkView> = api.links(item.id, item.node.workspaceId)

    /* Mints a link for an item this account holds the key of; returns it with the URL to hand out. Recorded in the ledger once the server took it. */
    /*
     * With `expectedVersionId` (a cleaned photo's), the server makes it only while that is the file's current and only
     * readable version; a server from before refuses it outright. A link made whose note in the ledger then failed throws
     * GrantUnrecorded with the link and its URL: it was made.
     *
     * In a family folder (docs/family-sharing-design.md 2): a family write, with its maker's record signed before anything
     * is minted, sent beside the link, and its digest put on the folder's list once the server took it.
     */
    fun createLink(item: Opened, password: String?, expiresAt: Instant?, expectedVersionId: String? = null, onSend: () -> Unit = {}): Pair<LinkView, String> = writing {
        asShown(item, onSend) { now, going -> createLinkOnce(now, password, expiresAt, expectedVersionId, going) }
    }

    /*
     * A share or a link of `item` as it was shown. The server refuses one that names a row it has moved past (`changeSeq`).
     * The item is then listed again, and sent again only while it opens from that listing, never from the row held before (it
     * may have left the folder since), with its name and contents still the ones shown: someone else sharing it, or a key
     * change, moves the number too. A refusal that listing it again doesn't explain is the answer, unless `unexplained` (never
     * asked about an item that isn't as it was shown) finds what else to send, which counts as one of the three. `send` calls
     * what it is handed right before its request goes out, which calls `onSend`. Whatever stops or fails between a refusal and
     * the next request carries that refusal (`addSuppressed`): nothing was granted (ImageClean.grant).
     */
    private fun <T> asShown(item: Opened, onSend: () -> Unit, unexplained: () -> Boolean = { false }, send: (Opened, going: () -> Unit) -> T): T {
        val ws = item.node.workspaceId
        var now = item
        var again = 3
        var before: ApiError? = null
        while (true) {
            var out = false
            try { return send(now) { onSend(); out = true } } catch (failed: Exception) {
                if (failed !is ApiError || failed.status != 409 || failed.code != "stale" || again-- == 0) {
                    if (!out) before?.let { failed.addSuppressed(it) }
                    throw failed
                }
                before = failed
                now = try {
                    // A family folder's next key opens only once the family was checked again, as a move's retry has it.
                    familyOf(ws)?.let { group -> catchUpFamily(group) }
                    listedNow(item)?.takeIf { found ->
                        found.name == item.name && found.node.currentVersion?.id == item.node.currentVersion?.id &&
                            (found.node.changeSeq != now.node.changeSeq || found.node.keyEpoch != now.node.keyEpoch || unexplained())
                    }
                } catch (look: Exception) {
                    throw look.apply { addSuppressed(failed) }
                } ?: throw failed
            }
        }
    }

    /*
     * `item` as its folder lists it now (one in no folder: as its own listing has it), opened from that, and still the row held
     * once every page is in, under the change number it was served with; null when it isn't there, doesn't open, or moved on
     * meanwhile. An Undo puts the same records back under a newer number (`restoredRow`), which nothing listed here vouches for.
     */
    internal fun listedNow(item: Opened): Opened? {
        val ws = item.node.workspaceId
        val listed = list(item.node.parentId ?: item.id, ws, fresh = true, served = true)
        val inFolder = item.node.parentId != null
        val served = if (inFolder) listed.rows.firstOrNull { it.id == item.id }?.node else listed.folder
        val number = if (inFolder) listed.numbers[item.id] else listed.folder?.changeSeq
        return nodes.row(ws, item.id)?.takeIf { held -> served != null && sameRecords(held.node, served) && held.node.changeSeq == number }
    }

    private val ownGrants = OwnGrants()

    /* A share or a link sent naming the item's change number, as shown or as this account's own last one left it. */
    private fun <T> grant(item: Opened, body: JSONObject, send: (JSONObject) -> DriveApi.Granted<T>): T {
        val seq = ownGrants.seq(item.node)
        seq?.let { body.put("changeSeq", it) }
        return send(body).also { ownGrants.note(item.node, seq, it.changeSeq) }.made
    }

    private fun createLinkOnce(item: Opened, password: String?, expiresAt: Instant?, expectedVersionId: String?, onSend: () -> Unit): Pair<LinkView, String> {
        val family = shareableAsFamily(item)
        val nodeKey = (if (family) writableKey(item) else nodes.key(item)) ?: throw ApiError(500, "Node not opened")
        val linkId = IdField.LINK.mint(item.node.workspaceId)
        val ctx = LinkContext(item.node.workspaceId, item.id, item.node.keyEpoch, linkId.id)
        val record = if (family) try {
            areaLedger.familyShareRecord(item.node.workspaceId, item.id, com.hushos.core.ShareGrantee.Link(linkId.id), com.hushos.core.ShareRole.VIEWER, listedKeys(item.node.workspaceId))
        } catch (refused: com.hushos.core.CoreException) {
            throw com.hushos.app.data.families.familyShareRefused(refused)
        } else null
        val created = linkCreate(ctx, nodeKey, password)
        val body = JSONObject().put("workspaceId", item.node.workspaceId).putId(linkId).put("token", created.token)
            .put("keyEpoch", item.node.keyEpoch.toLong()).put("linkEnvelope", created.linkEnvelope).put("linkSalt", created.linkSalt)
            .put("secretEnvelope", created.secretEnvelope).put("hasPassword", created.hasPassword)
            .put("expiresAt", expiresAt?.toString() ?: JSONObject.NULL)
        record?.let { body.put("record", it.json()) }
        val url = linkUrl(api.session.origin, created.token, created.secret)
        val send = { grant(item, body) { api.createLink(item.id, it, expectedVersionId, onSend) } }
        val (link, toList) = try {
            if (record == null) send() to null else grantInFamily(item.node.workspaceId, record, item.id, linkGrantee(linkId.id), send)
        } catch (refused: ApiError) {
            // The item's cap on links (1,000), in the person's words.
            throw com.hushos.app.data.families.familyShareRefusal(refused) ?: refused
        }
        // The family's list, not this account's own ledger, is what a key change carries it by. A list that didn't take it
        // leaves the link standing, whatever the reason; the caller says so.
        if (toList != null) return link.copy(unlisted = !listMade(toList)) to url
        val made = link to url
        try {
            updateSettings { it.addLink(ctx.linkId, item.id) }
        } catch (error: Exception) {
            throw GrantUnrecorded(made, error)
        }
        return made
    }

    /* The URL of an existing link, from the owner's sealed copy of its secret; null for one made before it was kept. A link of an older derivation is refused. */
    fun linkUrlOf(link: LinkView, item: Opened): String? {
        LinkKdf.check(link.kdfVersion)
        val nodeKey = nodes.key(item) ?: return null
        val sealed = link.secretEnvelope ?: return null
        val owned = linkSecretOpen(LinkContext(item.node.workspaceId, item.id, link.keyEpoch, link.id), nodeKey, base64urlDecode(sealed))
        return linkUrl(api.session.origin, base64urlEncode(owned.token), base64urlEncode(owned.secret))
    }

    /* Out of the ledger first (saved before the server hears of it), so no rotation ever seals it again. */
    /* False only for a family link whose removal from the family's list is still owed (END_UNLISTED). */
    fun revokeLink(link: LinkView, item: Opened): Boolean {
        if (isFamilyWorkspace(item.node.workspaceId)) return endFamilyShare(item, linkGrantee(link.id.lowercase()), link.record) { api.revokeLink(link.id, item.node.workspaceId, it) }
        refuseFamilyWrite(item.node.workspaceId)
        var held = false
        updateSettings { held = held || it.ledger.hasLink(link.id, item.id); it.removeLink(link.id) }
        endMine(item, { if (held) updateSettings { it.addLink(link.id, item.id) } }) { api.revokeLink(link.id, item.node.workspaceId) }
        return true
    }

    /*
     * A share or link of My files ended on the server, its ledger entry already taken off. Ended already (its answer was
     * lost) is done. Refused outright, it stands (or a newer one to the same person does): the entry is put back
     * (`restore`), or the next key change would leave them out. With no definite answer, or none there, it stays off.
     *
     * The item's key change is owed (PendingRotations) from before the request goes: it may land though no answer comes, or
     * the app may stop right after it, and the row is then gone with nobody left to press Stop. The next Drive open changes
     * the keys, which also ends a share that still stood, since it is off the ledger. Refused outright, nothing is owed for it.
     * One that went out and got no definite answer throws StopUnanswered.
     */
    private fun endMine(item: Opened, restore: () -> Unit, end: () -> Unit) {
        val pending = PendingRotations.of(context)
        val owed = (item.node.workspaceId to item.id) in pending.all()
        // Kept if the phone can: one too full for it still stops the access.
        val entry = runCatching { pending.add(item.node.workspaceId, item.id) }.onFailure { unnotedStops.add(item.node.workspaceId to item.id) }.getOrNull()
        // A new stop waits for none of an earlier one's pauses.
        retries.remove(item.id)
        try {
            try { end() } catch (_: AlreadyEnded) {}
            // Again now it has landed: a key change that ran while it was on its way cleared none of what it owes.
            runCatching { pending.add(item.node.workspaceId, item.id) }.onFailure { unnotedStops.add(item.node.workspaceId to item.id) }
        } catch (error: Exception) {
            if (error is SharedAgain || (error is ApiError && error.status in 400..499)) {
                runCatching(restore).onFailure(error::addSuppressed)
                // Its own only: another stop of the item may have landed meanwhile, and owes it.
                if (!owed && entry != null) runCatching { pending.remove(item.node.workspaceId, item.id, entry) }
            } else if (com.hushos.app.data.families.unanswered(error)) throw StopUnanswered(error)
            throw error
        }
    }

    /*
     * A share or link ended in a family folder (endGrant), `grantee` as the row pressed names them. The item's new keys
     * come after (rekeyFamilyItem: docs/family-sharing-design.md 4, as built).
     */
    private fun endFamilyShare(item: Opened, grantee: String, record: com.hushos.core.SignedShareRecord?, end: (going: () -> Unit) -> Unit): Boolean =
        endGrant(item.node.workspaceId, item.id, grantee, record, end)

    /*
     * Changes a link's password (`password`: null keeps it, "" removes it) and or its
     * end date (`expiresAt`: null keeps it, Optional.empty() clears it). A new password
     * reseals the same secret, so the address people already have keeps working.
     */
    fun updateLink(link: LinkView, item: Opened, password: String?, expiresAt: java.util.Optional<Instant>?): LinkView = writing {
        // A family link's password and end date are changed as in My files, as a family write (the record names the link only).
        if (isFamilyWorkspace(item.node.workspaceId) && !familyTarget(item.node.workspaceId)) throw FamilyUnavailable()
        val body = JSONObject().put("workspaceId", item.node.workspaceId).put("keyEpoch", link.keyEpoch.toLong())
        if (password != null) {
            LinkKdf.check(link.kdfVersion)
            val nodeKey = nodes.key(item) ?: throw ApiError(500, "Node not opened")
            val sealed = link.secretEnvelope ?: throw ApiError(409, "This link can’t be changed. Turn it off and make a new one.")
            val made = linkReseal(LinkContext(item.node.workspaceId, item.id, link.keyEpoch, link.id), nodeKey, base64urlDecode(sealed), password.ifEmpty { null })
            body.put("seal", JSONObject().put("linkEnvelope", made.linkEnvelope).put("linkSalt", made.linkSalt)
                .put("hasPassword", made.hasPassword).put("secretEnvelope", made.secretEnvelope))
        }
        if (expiresAt != null) body.put("expiresAt", expiresAt.map<Any> { it.toString() }.orElse(JSONObject.NULL))
        api.updateLink(link.id, body)
    }

    /*
     * A copy nobody was given removed (DriveApi.removeWhileOnly), never by its id alone: one someone saved into, shared, moved,
     * renamed or tagged since stays. `madeIn`: the folder it was saved into, never the parent a later listing shows; a file is
     * made with its name at version 1 (a key change re-seals it there). Sent once more when no answer came: the route answers a copy already gone as gone.
     */
    fun removeCopy(copy: Opened, versionId: String, madeIn: String): CopyRemoval {
        val ws = copy.node.workspaceId
        fun remove() = writing {
            familyTarget(ws)
            api.removeWhileOnly(copy.id, versionId, ws, madeIn, MADE_AT)
        }
        return try {
            try { remove() } catch (_: Unreachable) { remove() }
            remove(ws, copy.id)
            CopyRemoval.REMOVED
        } catch (_: NotFound) {
            remove(ws, copy.id)
            CopyRemoval.REMOVED
        } catch (error: Exception) {
            if (error is ApiError && error.status == 409 && error.code == "stale") CopyRemoval.CHANGED else CopyRemoval.LEFT
        }
    }

    /*
     * A write that takes something away for good: its folder's own gate, then `allowed`, what the screens know and the ledger
     * doesn't (a session that ended, a family check that got no answer since), asked last of all, each time the request goes.
     */
    internal fun <T> deletingForGood(workspaceId: String, allowed: () -> Boolean, send: (family: Boolean, last: () -> Unit) -> T): T = writing {
        val family = familyTarget(workspaceId)
        sendingIntoFamily(workspaceId)
        send(family) { requireAllowed(allowed) }
    }

    /* Deletes an earlier version of a file for good: in a family folder only while this device may write there. */
    fun discardVersion(item: Opened, version: VersionListView, allowed: () -> Boolean) = item.node.workspaceId.let { ws ->
        deletingForGood(ws, allowed) { _, last -> api.discardVersion(version.id, ws, last) }
    }

    /* Everything beneath `beneath`, the file's version, or none of it (`DriveApi.discardHistory`). */
    internal fun discardHistory(item: Opened, beneath: String, changes: ChangesShown, versions: Int?, allowed: () -> Boolean) = item.node.workspaceId.let { ws ->
        deletingForGood(ws, allowed) { _, last -> api.discardHistory(item.id, ws, beneath, changes, versions, last) }
    }

    /* One batch of every earlier version in this account's own drive, those that were `shown` (`EarlierVersions.remove`). */
    fun discardEarlierVersions(shown: com.hushos.app.data.drive.RemovalShown, allowed: () -> Boolean): EmptyTrashResult = workspaceId.let { ws ->
        deletingForGood(ws, allowed) { _, last -> api.discardSuperseded(ws, shown, last) }
    }

    /* Files a report on an item shared with this account, or on a file somebody sent it through a link; the session names the reporter. */
    fun report(item: Opened, category: String, reason: String, email: String?): Boolean {
        // Never for a family folder's own items: there is nobody's share to report through, and the item is the family's.
        if (!item.mayReportSent) refuseFamilyWrite(item.node.workspaceId)
        val nodeKey = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val operators = PublicApi(api.session.origin).operators()
        return api.fileReport(Reports.body(operators, item, nodeKey, category, reason, email, JSONObject().put("share", true)))
    }

    // Contacts and shares to people

    /* The settings key the server holds, opened under the account key; null until some device stored one. */
    private fun openSettingsKey(stored: Auth.StoredSettings): ByteArray? {
        settingsKey?.let { return it }
        val wrapped = stored.key ?: return null
        return settingsKeyOpen(api.session.userId, unlockAccount(), wrapped).also { settingsKey = it; settingsKeyEnvelope = wrapped }
    }

    /*
     * The settings key the rollback marks are sealed under (SettingsMark): the envelope kept beside them when it opens
     * under the account key (it does until a master-key rotation), else the one this vault opened, else the server's
     * (`served` when the caller has just read it). With `create`, an account with none gets one; without, null.
     */
    internal fun marksKey(kept: com.hushos.core.SettingsKeyEnvelope?, create: Boolean, served: Auth.StoredSettings?): MarksKey? {
        if (kept != null) runCatching { settingsKeyOpen(api.session.userId, unlockAccount(), kept) }.getOrNull()?.let { return MarksKey(it, kept) }
        val cached = settingsKey
        val cachedEnvelope = settingsKeyEnvelope
        if (cached != null && cachedEnvelope != null) return MarksKey(cached, cachedEnvelope)
        val stored = served ?: Auth.settings(context, api.session)
        stored.key?.let { wrapped -> return MarksKey(openSettingsKey(stored) ?: return null, settingsKeyEnvelope ?: wrapped) }
        if (!create) return null
        val key = settingsKeyForSave()
        return settingsKeyEnvelope?.let { MarksKey(key, it) }
    }

    /* This account's rollback marks, opened under the settings key through this vault. */
    internal fun marks(served: Auth.StoredSettings? = null) = SettingsMark.of(context, api.session.token) { kept, create -> marksKey(kept, create, served) }

    /*
     * The settings key for the next save: the stored one, or a new one wrapped under the account key and stored first
     * (once per account; a device that raced reads the one that won and uses that).
     */
    private fun settingsKeyForSave(): ByteArray {
        settingsKey?.let { return it }
        val stored = Auth.settings(context, api.session)
        openSettingsKey(stored)?.let { return it }
        val made = settingsKeyCreate(api.session.userId, unlockAccount())
        try {
            // Under this vault's own session: a key is stored once and for good, so never into another account.
            Auth.putSettingsKey(context, made.envelope, api.session)
        } catch (error: AuthFailure) {
            if (error.status != 409) throw error
            return openSettingsKey(Auth.settings(context, api.session)) ?: throw error
        }
        settingsKey = made.key
        settingsKeyEnvelope = made.envelope
        return made.key
    }

    /*
     * The settings as the server holds them, refused when older than this device has seen (see readServedSettings).
     * Version 2 opens under the settings key. Version 1 (sealed under a key off the identity, which a stolen identity
     * key opened) no longer opens: it reads as no settings at its stored sequence, and the next save goes over it.
     */
    fun loadSettings(): Settings = settingsServed().first

    /*
     * The settings as loadSettings reads them, with what the server served them in (the area ledger opens those itself).
     * What acts: a key sealed, a check judged, a save. Never settings another process or vault of this phone has overtaken,
     * which may have taken back what the act goes by: those are read again.
     */
    internal fun settingsServed(): Pair<Settings, Auth.StoredSettings> {
        repeat(SETTINGS_ASKS) {
            val (settings, served, late) = readSettingsNow()
            if (!late) return settings to served
        }
        throw ContactMoved()
    }

    /* The settings as served now; `late` when later ones are known on this phone, which this vault hasn't read itself. */
    private data class ReadNow(val settings: Settings, val served: Auth.StoredSettings, val late: Boolean)

    private fun readSettingsNow(): ReadNow {
        // Taken before the read: a guard write or a save while it runs leaves its copy unused (settingsToLook).
        val generation = memory.generation.get()
        val read = try {
            val userId = api.session.userId
            val identity = identityKeys()
            // A mark an earlier app kept per identity carries over first, so the per-account one never starts lower.
            marks().adopt(userId, listOf(identity.encryptionPublicKey))
            // What this phone had seen as the question left: what is served is held to that (readServedSettings).
            val asked = marks().read(userId)
            val stored = Auth.settings(context, api.session)
            val read = readServedSettings(userId, stored.envelope, stored.sequence, asked, marks(stored)) {
                openSettingsKey(stored) ?: throw AuthFailure("Your settings key is missing. Sign in again.")
            }
            val (settings, served) = latest(read.settings, stored)
            ReadNow(settings, served, late = settings.version < read.seen)
        } catch (failed: Exception) {
            // Any read that didn't finish (no answer, the identity or the marks unreadable, a rollback refused): no reader
            // goes on with an earlier copy; each reads, and fails or is refused, itself.
            settingsCopy = null
            throw failed
        }
        // Late ones are never kept for the next reader that looks.
        if (!read.late) settingsCopy = SettingsCopy(generation, memory.clock(), read.settings.json.toString(), read.settings.version, read.served)
        return read
    }

    /*
     * One settings read serves the readers that only look, for a short while, as on the web (lib/trust/contacts.ts): a family
     * sync's steps (the pin it accepts against, the pin it settles over, whether this person vouched), whether a family
     * was checked, and the contacts list. What is reused is only ever what a fresh read above checked against the marks,
     * handed out as a copy of its own. Never reused: a read under the guard turn (trust, an act on a contact, a family's
     * verdicts), a save's base (updateSettings), a rotation, a push's names: those call loadSettings and read now.
     * The copy is dropped by any guard write or settings save in this process (TrustMemory's generation moves), and after
     * SETTINGS_REUSE_MS; a copy older than the marks every vault of this phone raises (another vault read or wrote later
     * settings) is read again. A save over a copy another device moved past is refused by the server's compare-and-set,
     * and moves the generation, so the next read is fresh.
     */
    private class SettingsCopy(val generation: Long, val at: Long, val json: String, val version: ULong, val served: Auth.StoredSettings)
    private var settingsCopy: SettingsCopy? by Held(null)

    /*
     * The latest settings this vault read or saved, however long ago: what a read goes on with when its own answer comes
     * after them (readSettingsNow). The family ledger refuses anything older than it opened, so it needs these too.
     */
    private val latestSettings = java.util.concurrent.atomic.AtomicReference<SettingsCopy?>()

    /* Those settings, or these when they are as late or later. */
    private fun latest(settings: Settings, served: Auth.StoredSettings): Pair<Settings, Auth.StoredSettings> {
        val these = SettingsCopy(0, 0, settings.json.toString(), settings.version, served)
        val held = holding { latestSettings.updateAndGet { if (it != null && it.version > these.version) it else these }!! }
        return if (held === these) settings to served else Settings(JSONObject(held.json), held.version) to held.served
    }

    internal fun settingsToLook(): Pair<Settings, Auth.StoredSettings> {
        val held = settingsCopy
        if (held != null && held.generation == memory.generation.get() && memory.clock() - held.at in 0 until SETTINGS_REUSE_MS &&
            marks(held.served).read(api.session.userId).settings <= held.version
        ) return Settings(JSONObject(held.json), held.version) to held.served
        // Late ones will do here (readServedSettings): the answer is what the account held as the question left.
        return readSettingsNow().let { it.settings to it.served }
    }

    /*
     * Compare-and-set: read, change, seal one version up, save over the version read. Another device
     * saving in between is a 409: read again and apply the change again, up to three tries. The JSON
     * is edited in place, so fields this app doesn't know (the web's, a later client's) survive.
     */
    internal fun updateSettings(beforeSend: ((base: ULong) -> Unit)? = null, change: (Settings) -> Unit): Settings {
        val key = settingsKeyForSave()
        var attempt = 0
        while (true) {
            val settings = loadSettings()
            change(settings)
            // Removals count against the room the document has: the oldest go first (docs/optional-verification.md 2.7).
            settings.fit()
            // Each attempt names the sequence it lands over (a contact act's pending record), before it is sent.
            beforeSend?.invoke(settings.version)
            val next = settings.version + 1uL
            memory.generation.incrementAndGet()
            try {
                // Always version 2, under the settings key: a version 1 document is moved over by its first save here.
                // Named over the stored sequence and sealed at one above it, the version the server stores it at.
                val sealed = settingsSeal(api.session.userId, key, next, settings.text())
                Auth.putSettings(context, settings.version, sealed, api.session)
                // Always version 2: from here on, no document at all is a rollback.
                marks().recordSettings(api.session.userId, next, sealedV2 = true)
                return Settings(settings.json, next).also { latest(it, Auth.StoredSettings(sealed, settingsKeyEnvelope, next)) }
            } catch (error: AuthFailure) {
                if (error.status != 409 || ++attempt >= 3) throw error
            } finally {
                // Landed, refused or unknown: a read that ran while the save was out (and took the generation from
                // before it) is not reused after it either.
                memory.generation.incrementAndGet()
            }
        }
    }

    /* Everyone pinned, newest first. */
    fun contacts(): List<ContactPin> = settingsToLook().first.contacts.values.sortedByDescending { it.pinnedAt }

    /* This account's own fingerprint, for the other person to check. */
    fun ownFingerprint(): String = ownFingerprint(identityKeys())

    /*
     * The words for Your twelve words, as of now: the served identity is read first, and when it is not the one this
     * process opened (the keys were replaced on another device), that one is forgotten and the served one opened, so
     * the words are those of the identity the server serves at this moment, re-derived from its private halves. It
     * needs the server: offline it fails rather than show words it can't confirm are current, and a 401 ends the session.
     */
    fun currentOwnFingerprint(): String = ownFingerprint(servedIdentityKeys())
    /* The same by the identity in use, asking nobody; null while there is none (the one it was is no longer served). */
    fun fingerprintInUse(): String? = ownIdentities.inUse()?.let(::ownFingerprint)

    fun shares(item: Opened): List<OwnedShare> = api.shares(item.id, item.node.workspaceId)

    /*
     * Shares an item with a contact: the served keys must be the ones the pin (verified or first-seen) holds and agree
     * with this phone's guard (`trustGrantee`), then the node key is sealed to them (hybrid, signed with both
     * halves of this account's identity), and the share goes in the ledger once the server took it. A changed account
     * throws AccountChanged: nothing is shared.
     */
    fun share(item: Opened, pin: ContactPin, role: String): ShareResult = writing {
        // Refused where it can't be shared before anyone is looked up: nothing about the share leaves the phone.
        shareableAsFamily(item)
        share(item, checkGrantee(pin), role)
    }

    /*
     * Whether `item` is shared as a family folder's (docs/family-sharing-design.md 2), refused where this account may not
     * share it: a family folder that can't be written now, or whose setting doesn't allow this person. Asked before
     * anything is looked up, made (a photo cleaned or replaced for a share included) or sent.
     */
    fun shareableAsFamily(item: Opened): Boolean {
        val ws = item.node.workspaceId
        val family = isFamilyWorkspace(ws)
        if (family) { if (!familyTarget(ws)) throw FamilyUnavailable(); requireMayShare(ws) } else refuseFamilyWrite(ws)
        return family
    }

    /* The contact's served keys checked against the pin and the guard; a changed account throws AccountChanged. */
    fun checkGrantee(pin: ContactPin): CheckedGrantee = checked(pin.userId, pin.email)

    private fun checked(userId: String, email: String): CheckedGrantee {
        val contact = Auth.lookupContact(context, email, api.session)
        if (!contact.userId.equals(userId, ignoreCase = true)) throw ContactProblem.otherAccount()
        // Every guard write and settings save moves the generation: one during the check (a legacy pin made first-seen,
        // a succession followed, a first guard entry) is a change in trust, which the caller refreshes for.
        val generation = memory.generation.get()
        val keys = trustGrantee(contact, follow = true)
        return CheckedGrantee(contact, keys, memory.generation.get() != generation)
    }

    /*
     * Shares `item` with someone already checked. With `expectedVersionId` (a cleaned photo's), the server grants it only
     * while that is the file's current and only readable version, under the same lock every save takes; a server from
     * before refuses it outright. A share made whose note in the ledger then failed throws GrantUnrecorded with it.
     * Refused as out of date over an item that is as it was shown, it may be the person's keys that moved, by an upgrade just
     * now, or this account's own, by one on another device: both are read again, and it goes again if either did (`asShown`).
     */
    fun share(item: Opened, grantee: CheckedGrantee, role: String, expectedVersionId: String? = null, onSend: () -> Unit = {}): ShareResult = writing {
        var to = grantee
        var own = identityKeys().keyVersion
        asShown(item, onSend, unexplained = {
            // As the family stands now: nobody is looked up for a share it no longer allows.
            shareableAsFamily(item)
            val now = checked(to.contact.userId, to.contact.email)
            // An upgrade keeps the signing key, so no refused signature tells of this account's own.
            val mine = servedIdentityKeys().keyVersion
            val moved = mine != own || !now.keys.kemPublicKey.contentEquals(to.keys.kemPublicKey)
            own = mine
            to = CheckedGrantee(now.contact, now.keys, to.trustChanged || now.trustChanged)
            moved
        }) { now, going -> shareOnce(now, to, role, expectedVersionId, going) }
    }

    private fun shareOnce(item: Opened, grantee: CheckedGrantee, role: String, expectedVersionId: String?, onSend: () -> Unit): ShareResult {
        val family = shareableAsFamily(item)
        val nodeKey = (if (family) writableKey(item) else nodes.key(item)) ?: throw ApiError(500, "Node not opened")
        val contact = grantee.contact
        val keys = identityKeys()
        val ctx = ShareContext(item.node.workspaceId, item.id, item.node.keyEpoch, contact.userId, api.session.userId)
        // In a family folder: a record its maker signs over the grantee's checked keys, sent beside the share and then put
        // on the folder's list.
        val record = if (family) try {
            areaLedger.familyShareRecord(item.node.workspaceId, item.id, com.hushos.core.ShareGrantee.User(contact.userId.lowercase(), grantee.keys.encryptionPublicKey, grantee.keys.kemPublicKey),
                com.hushos.app.data.families.shareRole(role), listedKeys(item.node.workspaceId))
        } catch (refused: com.hushos.core.CoreException) {
            throw com.hushos.app.data.families.familyShareRefused(refused)
        } else null
        val envelope = shareSealTo(ctx, nodeKey, keys, grantee.keys)
        // The server compares the record's grantee with this id as written: the same lowercase id on both.
        val body = JSONObject().put("workspaceId", item.node.workspaceId).put("granteeUserId", if (family) contact.userId.lowercase() else contact.userId).put("role", role)
            .put("keyEpoch", item.node.keyEpoch.toLong()).put("shareEnvelope", base64urlEncode(envelope))
        record?.let { body.put("record", it.json()) }
        val send = { grant(item, body) { api.createShare(item.id, it, expectedVersionId, onSend) } }
        val (share, toList) = try {
            if (record == null) send() to null else grantInFamily(item.node.workspaceId, record, item.id, contact.userId, send)
        } catch (error: Exception) {
            // A family share's own refusals, in the person's words: someone in the family, or someone another member shared it with.
            throw (error as? ApiError)?.let { com.hushos.app.data.families.familyShareRefusal(it) } ?: error
        }
        val made = ShareResult(share, grantee.trustChanged)
        if (toList != null) {
            // The family's list, not this account's own ledger, is what a key change carries it by. The share stands
            // whatever becomes of that write (or of the seal's note); the caller says when it isn't listed.
            runCatching { ShareSeals.of(context).record(mapOf(share.id to ShareSeals.Seal(keys.keyVersion, contact.keyVersion))) }
            return made.copy(unlisted = !listMade(toList))
        }
        try {
            ShareSeals.of(context).record(mapOf(share.id to ShareSeals.Seal(keys.keyVersion, contact.keyVersion)))
            updateSettings { it.addShare(item.id, contact.userId) }
        } catch (error: Exception) {
            throw GrantUnrecorded(made, error)
        }
        return made
    }

    /* Out of the ledger first (saved before the revoke and the rotation after it), so no rotation seals to them again. */
    /* False only for a family share whose removal from the family's list is still owed (END_UNLISTED). */
    fun revokeShare(share: OwnedShare, item: Opened): Boolean {
        if (isFamilyWorkspace(item.node.workspaceId)) return endFamilyShare(item, share.granteeId, share.record) { api.revokeShare(share.id, item.node.workspaceId, it) }
        refuseFamilyWrite(item.node.workspaceId)
        var held = false
        updateSettings { held = held || it.ledger.hasShare(item.id, share.granteeId); it.removeShare(item.id, share.granteeId) }
        endMine(item, { if (held) updateSettings { it.addShare(item.id, share.granteeId) } }) { api.revokeShare(share.id, item.node.workspaceId) }
        return true
    }

    /*
     * Replaces this account's sharing keys (X25519, Ed25519, ML-KEM) by a succession the current signing key signs
     * (docs/integrity-design.md, section 4): people who checked the old words follow it without comparing again. The
     * settings move to their own key first if they are still sealed under the identity, the new identity is stored,
     * opened (the old one joins the history, which still opens what was shared to it), and every share in the ledger
     * is sealed again under the new keys. Returns how many shares were sealed again and who was left out.
     */
    fun replaceSharingKeys(progress: (done: Int, total: Int) -> Unit = { _, _ -> }): RotationResult {
        val userId = api.session.userId
        // A succession is signed with both halves: a version 1 identity is upgraded first.
        val opened = identityKeys()
        // Signed over the identity opened, never over whatever the server serves now.
        val succession = try {
            succeedOwnIdentity(userId, unlockAccount(), opened, Auth.identity(context, api.session))
        } catch (error: IdentityMoved) {
            forgetIdentity()
            throw error
        }
        Auth.succeedIdentity(context, succession, unlockedKey().version, api.session)
        // From here the shares wait to be sealed again: a pass cut short is finished on the next Drive open, never by minting again.
        ShareSeals.of(context).pending = succession.identity.keyVersion
        forgetIdentity()
        // The keys are replaced from here on, whatever happens next: a failure below is said, not undone or retried by minting again.
        val later = RotationResult(0, listOf("Some shares aren’t updated yet. HushOS tries again the next time you open it."))
        val keys = try {
            identityKeys()
        } catch (error: Exception) {
            if (!com.hushos.app.data.families.FamilySync.mayPass(error)) throw error
            return later
        }
        if (keys.signingPublicKey != succession.identity.signingPublicKey) return later
        return try {
            resealLedgerShares(progress)
        } catch (error: Exception) {
            if (error is NotAuthenticated) throw error
            later
        }
    }

    /*
     * The re-seal pass: every share in the ledger that needs it (see needsReseal) is sealed again with this account's
     * current identity, only to version 3 pins that vouch for the keys served now, never to X25519 alone. It finishes
     * a key replacement that failed or was cut short, upgrades older suites, and seals to grantees whose replaced keys
     * the person checked again. It follows nobody on its own, and looks up only the grantees of shares it seals. What
     * it sealed is recorded (ShareSeals); a pass with no failures clears the waiting replacement and is not run again
     * for a day.
     */
    internal fun resealLedgerShares(progress: (done: Int, total: Int) -> Unit = { _, _ -> }): RotationResult {
        val seals = ShareSeals.of(context)
        // People whose new keys were accepted or followed: everything shared with them is sealed again, whatever the record says.
        // Read before the settings, so every request this pass may acknowledge is judged against settings at least as new as
        // itself (a Continue queues before its save): one that lands after this read is never consumed by an older view.
        val queued = seals.queued
        val settings = loadSettings()
        val ledger = settings.ledger
        val keys = servedIdentityKeys()
        // What is in the Trash, asked once and only when a ledger item can't be found: a trashed item is left out of its
        // folder's listing exactly as a deleted one is, but restored it would still hold the old keys.
        val trashed by lazy { trashedIds() }
        val skipped = LinkedHashSet<String>()
        val served = HashMap<String, Contact?>()
        val sealTo = granteeSealer(settings)
        val failedFor = HashSet<String>()
        val todo = ledger.shares.filterValues { it.isNotEmpty() }
        var done = 0
        var failed = 0
        progress(0, todo.size)
        for ((index, entry) in todo.entries.withIndex()) {
            val (nodeId, people) = entry
            try {
                // Only a node confirmed gone (its folder lists without it, or the server says so) has nothing left to share:
                // its people are done with here. Anything else that stops this node (not found here yet, no network, a key
                // not opened, a trashed item that may come back) keeps them queued, so the next pass seals it.
                val item = try {
                    resolve(nodeId)
                } catch (gone: NotFound) {
                    if (nodeId in trashed) people.forEach { failedFor.add(it.lowercase()) }
                    continue
                } catch (unread: ItemUnreadable) {
                    // Nothing here can seal it again until it opens: its share still holds the old keys, so a replacement isn't done.
                    people.forEach { failedFor.add(it.lowercase()) }
                    failed++
                    continue
                }
                if (item.node.workspaceId != workspaceId) continue
                if (item.node.trashedAt != null) { people.forEach { failedFor.add(it.lowercase()) }; continue }
                val nodeKey = nodes.key(item) ?: throw ApiError(500, "A shared item couldn’t be opened to seal it again.")
                val rows = api.shares(item.id, item.node.workspaceId).filter { it.granteeId in people }
                val wire = rows.mapNotNull { share ->
                    // Someone no longer pinned keeps the envelope they have.
                    val pin = settings.pinOf(share.granteeId) ?: return@mapNotNull null
                    val owed = share.granteeId.lowercase() in queued
                    if (!owed && !needsReseal(share.suite, seals.get(share.id), keys.keyVersion, pin.keyVersion)) return@mapNotNull null
                    // The post-quantum key to seal to is only in a lookup; whether it may be sealed to is the guard's (sealTo).
                    val contact = served.getOrPut(share.granteeId) { runCatching { Auth.lookupContact(context, pin.email, api.session) }.getOrNull() }
                    val grantee = contact?.takeIf { it.userId.equals(share.granteeId, ignoreCase = true) }
                    if (grantee == null) { failedFor.add(share.granteeId.lowercase()); return@mapNotNull null }
                    JSONObject().put("id", share.id).put("granteeUserId", share.granteeId).put("grantee", grantee.served.toJson())
                }
                val plan = planReseal(item.id, wire, emptyList(), ledger, sealTo)
                skipped.addAll(plan.skipped)
                val sealedTo = plan.shares.map { it.granteeUserId.lowercase() }.toSet()
                wire.forEach { share -> share.getString("granteeUserId").lowercase().let { if (it !in sealedTo) failedFor.add(it) } }
                for (share in plan.shares) {
                    val ctx = ShareContext(item.node.workspaceId, item.id, item.node.keyEpoch, share.granteeUserId, api.session.userId)
                    api.resealShare(share.id, item.node.workspaceId, item.node.keyEpoch, base64urlEncode(shareSealTo(ctx, nodeKey, keys, share.to)))
                    // Sealed to the pinned keys, which are the ones served at this version.
                    seals.record(mapOf(share.id to ShareSeals.Seal(keys.keyVersion, served[share.granteeUserId]?.keyVersion)))
                    done++
                }
            } catch (error: Unreachable) {
                throw error
            } catch (error: NotAuthenticated) {
                throw error
            } catch (error: Exception) {
                android.util.Log.w("HushOSShares", "sealing the shares of $nodeId again failed: ${error.javaClass.name}")
                people.forEach { failedFor.add(it.lowercase()) }
                failed++
            } finally {
                progress(index + 1, todo.size)
            }
        }
        // Everyone queued whose shares were all sealed again (or who has none left) is let go; the rest stay for the next pass.
        seals.unqueue(queued.filterKeys { it !in failedFor })
        if (failed > 0) skipped.add("Some shares aren’t updated yet. HushOS tries again the next time you open it.")
        else {
            // Only a key replacement this pass sealed for (its identity or an older one): one begun while it ran waits for its own.
            seals.clearPending(upTo = keys.keyVersion)
            seals.passed(keys.keyVersion, System.currentTimeMillis())
        }
        return RotationResult(done, skipped.toList())
    }

    /* The ids of this drive's items in the Trash, as the server lists them (a parent's listing leaves them out). */
    internal fun trashedIds(): Set<String> {
        val ids = HashSet<String>()
        var after: String? = null
        do {
            val page = api.trashListing(workspaceId, after)
            page.items.forEach { ids.add(it.node.id) }
            after = page.nextCursor
        } while (after != null)
        return ids
    }

    /*
     * Whether the re-seal pass should run now: a key replacement is waiting to finish, or the last full pass is a day old or
     * sealed with keys this account has since moved on from.
     */
    fun resealDue(now: Long = System.currentTimeMillis()): Boolean {
        val seals = ShareSeals.of(context)
        return seals.pending != null || seals.queued.isNotEmpty() || now - seals.lastPass >= ShareSeals.PASS_INTERVAL_MS ||
            seals.passedWith.let { it != null && it < identityKeys().keyVersion }
    }

    /*
     * Rotates the subtree under `item` after a revoke; returns how many nodes were re-sealed and who was left out, and
     * why. Recorded first and cleared once it finishes, so one that stops (no trust set, no network) is tried again at
     * the next Drive open rather than left half done.
     */
    fun rotate(item: Opened, progress: (Int) -> Unit = {}): RotationResult = rotateInTurn(RekeyTop(item.node), progress, owedOnly = false)!!

    /* The same for an item whose own row may not open here (Kept.kt): only where it sits is asked of it. */
    internal fun rekey(top: RekeyTop): RotationResult = rotateInTurn(top, {}, owedOnly = false)!!

    /*
     * The key change of `nodeId` running in this drive, whichever device began it, walked to its end: false, with nothing
     * begun, when it has ended meanwhile.
     */
    internal fun finishRunning(nodeId: String): Boolean {
        if (api.runningRotation(workspaceId)?.first?.equals(nodeId, ignoreCase = true) != true) return false
        val row = api.rotationWork(workspaceId, nodeId, null).nodes.firstOrNull { it.node.id == nodeId }?.node
        // Past its top, it is a folder; the server hands the top out first.
        val top = if (row != null) RekeyTop(row) else RekeyTop(workspaceId, nodeId, isFolder = true, parentId = null)
        // Owed here (the app's end cut this device's own short): finished as that, and crossed off.
        if (PendingRotations.of(context).entry(workspaceId, nodeId) != null) { rekey(top); return true }
        return inTurns(workspaceId, nodeId) { change ->
            synchronized(syncLock) {
                synchronized(openTurn) {
                    if (api.runningRotation(workspaceId)?.first?.equals(nodeId, ignoreCase = true) != true) return@synchronized false
                    rotateSubtree(top, {}, change)
                    true
                }
            }
        }
    }

    /*
     * A key change in as many turns as it takes: what doesn't open is looked at, and what is kept read, between two of them, so no
     * other write waits for that.
     */
    private fun <T> inTurns(ws: String, root: String, turn: (KeyChange) -> T): T = KeyChange().use { change ->
        while (true) {
            // The next turn reads the work from its top, whatever the looks said.
            try { return turn(change) } catch (_: KeptWanted) { change.spares.load(this, ws, root) } catch (_: LookWanted) { change.look?.let { takeLooks(it) } } catch (_: KeysMoved) {}
        }
        @Suppress("UNREACHABLE_CODE") error("unreachable")
    }

    /*
     * In the catalogue's turns: a sync waits for the rotation, and the rotation for a batch opening, never one inside the
     * other (Batch.kt). `syncLock` first, as a sync takes it before its batches take `openTurn`.
     *
     * The record is read (or made) in the turn too, and cleared only while it is that one: a stop of someone else's access
     * meanwhile owes the item again, and what this run had sealed by then is still open to them. For the same reason a
     * rotation already running that wasn't started for this record (cut short before the stop, or another device's) is
     * finished first, and a new one follows it. A phone too full to keep a record changes the keys all the same.
     * `owedOnly`: null, with nothing done, when another run finished the item before this one's turn.
     */
    private fun rotateInTurn(item: RekeyTop, progress: (Int) -> Unit, owedOnly: Boolean): RotationResult? {
        refuseFamilyWrite(item.workspaceId)
        return inTurns(item.workspaceId, item.id) { change -> rotateInTurn(item, progress, owedOnly, change) }
    }

    private fun rotateInTurn(item: RekeyTop, progress: (Int) -> Unit, owedOnly: Boolean, change: KeyChange): RotationResult? {
        val ws = item.workspaceId
        val pending = PendingRotations.of(context)
        return synchronized(syncLock) {
            synchronized(openTurn) {
                if (owedOnly && (ws to item.id) !in pending.all()) return@synchronized null
                val unnoted = unnotedStops.remove(ws to item.id)
                val entry = if (unnoted) null else runCatching { pending.entry(ws, item.id) ?: pending.add(ws, item.id) }.getOrNull()
                try {
                    // Asked once the stop has landed, so one the server starts after this is late enough, whoever starts it.
                    val running = if (ws.equals(workspaceId, ignoreCase = true)) api.runningRotation(ws)?.takeIf { it.first.equals(item.id, ignoreCase = true) }?.second else null
                    val before = if (running != null && (entry?.began == null || running < entry.began)) rotateSubtree(item, progress, change) else null
                    val own = rotateSubtree(item, progress, change) { target -> if (entry != null) runCatching { pending.began(ws, item.id, entry, target) } }
                    if (entry != null) runCatching { pending.remove(ws, item.id, entry) }
                    own.copy(aside = own.aside || before?.aside == true)
                } catch (stopped: Exception) {
                    if (unnoted) unnotedStops.add(ws to item.id)
                    throw stopped
                }
            }
        }
    }

    /* Whether a key change of `item` is kept for the next Drive open. */
    fun keysOwed(item: Opened): Boolean =
        (item.node.workspaceId to item.id) !in unnotedStops && PendingRotations.of(context).entry(item.node.workspaceId, item.id) != null

    /* Items with a stop this phone had no room to note since their last key change began: no older record's counts for it. */
    private val unnotedStops: MutableSet<Pair<String, String>> = ConcurrentHashMap.newKeySet()

    /*
     * Rotations that stopped before they finished, tried again; one whose item is gone is forgotten. Returns how many finished.
     * Throws `KeysNeedUpdate`, once all were tried, when the server refused some because this version of the app is too old.
     * `again`: only those due for another try since they last didn't finish (`OwedRetry`). One run at a time, whoever asks: a
     * second finds nothing to do.
     */
    fun finishRotations(again: Boolean = false): Int {
        if (!finishing.compareAndSet(false, true)) return 0
        try { return finishOwed(again) } finally { finishing.set(false) }
    }

    /* Whether `finishRotations(again = true)` has anything to try now. Read on this phone: the server isn't asked. */
    fun rotationsDue(): Boolean = PendingRotations.of(context).all().any { (_, nodeId) -> retries[nodeId]?.due(owedClock()) != false }

    private val finishing = java.util.concurrent.atomic.AtomicBoolean()
    private val retries = ConcurrentHashMap<String, OwedRetry>()
    internal var owedClock: () -> Long = { android.os.SystemClock.elapsedRealtime() }

    private fun finishOwed(again: Boolean): Int {
        val pending = PendingRotations.of(context)
        fun failed(nodeId: String, error: Throwable) = retries.getOrPut(nodeId) { OwedRetry() }.failed(error, owedClock())
        var finished = 0
        var stuck: Exception? = null
        val refused = ArrayList<String?>()
        var refusal: Exception? = null
        for ((ws, nodeId) in pending.all()) {
            if (ws != workspaceId) { pending.remove(ws, nodeId); continue }
            if (again && retries[nodeId]?.due(owedClock()) == false) continue
            var name: String? = null
            try {
                val item = try {
                    resolve(nodeId).let { name = it.name; RekeyTop(it.node) }
                } catch (unread: ItemUnreadable) {
                    // Its own row doesn't open: what is kept of it may open what is inside, and where it sits is all a new key needs.
                    RekeyTop(nodes.unread(ws, nodeId) ?: throw unread)
                } catch (error: NotFound) {
                    // In the Trash it is left out of its folder's listing as a deleted item is; restored, it would still open
                    // with the keys the stopped share had, so the rotation stays owed. Only a deletion lets it go.
                    val gone = try {
                        deletedForGood(nodeId)
                    } catch (said: Exception) {
                        // The server's answer about this item, or none, holds up no other. This version refused is every item's, of one
                        // in the Trash there is nothing to say, and anything else (a refused drive, a sign-out) ends the run.
                        val unclear = said is Unreachable || (said is ApiError && said.code != "trashed" && !Problems.refusedAsOld(said))
                        if (!unclear) throw said
                        stuck = stuck ?: said
                        failed(nodeId, said)
                        false
                    }
                    if (gone) pending.remove(ws, nodeId)
                    continue
                }
                if (rotateInTurn(item, {}, owedOnly = true) != null) finished++
                retries.remove(nodeId)
            } catch (error: Exception) {
                failed(nodeId, error)
                // In a folder in the Trash, which the server doesn't list (409 `trashed`): owed until it opens again. Or another
                // item's key change is under way (409 `rotating`), which may be owed here too: it goes first, this one next time.
                if (error is ApiError && (error.code == "trashed" || error.code == "rotating")) continue
                // By the refusal, whether or not the item's name opens here: only an update helps, and nothing else says so.
                if (error is RotationOutdated) name = null // Some of its keys did change: said without its name.
                if (Problems.refusedAsOld(error) || error is RotationOutdated) { refused.add(name); refusal = refusal ?: error; continue }
                // One that can't finish (its item, or one below it, doesn't open here) stays owed and never holds up the rest.
                if (error !is ItemUnreadable && error !is RotationStuck && error !is NewerFormat) throw error
                stuck = stuck ?: error
            }
        }
        refusal?.let { throw KeysNeedUpdate(refused, finished, it) }
        // None finished and one couldn't: said as that one's failure, as before.
        if (finished == 0) stuck?.let { throw it }
        return finished
    }

    internal fun workspaceKeyBytes(): ByteArray? = workspaceKey

    /*
     * A copy into another workspace (a shared folder, or "Save a copy" of
     * something shared here): the server keeps objects per workspace, so the
     * file is fetched and uploaded again, thumbnail and all. Folders go node by
     * node. Each record is signed as its source checks here, now (Prior): a
     * verified original, in this drive or a share from a checked contact, gets
     * the ordinary statement; one saved from a link stays saved; anything else
     * is re-sealed. Without the trust set nothing is copied. What in a folder doesn't open here is left out and said
     * (CopiedInPart), the rest copied.
     */
    fun copyAcross(id: String, parentId: String, name: String? = null, trust: Trust? = null, begun: PasteBegun = PasteBegun(), progress: (Float) -> Unit = {}): Opened =
        leavingOut { left -> acrossInside(id, parentId, name, trust, left, begun, progress) }

    /* A copy that counts what in its folders didn't open here; any says so once the rest is copied. */
    private fun leavingOut(copy: (left: () -> Unit) -> Opened): Opened {
        var left = 0
        val made = copy { left++ }
        if (left > 0) throw CopiedInPart(made.name, left)
        return made
    }

    /* Whether a file's current version opens with its key: one whose name does and whose content doesn't can't be copied either. */
    private fun contentOpens(item: Opened): Boolean = item.isFolder || item.node.currentVersion == null ||
        try { openVersion(item); true } catch (_: com.hushos.core.CoreException) { false }

    private fun acrossInside(id: String, parentId: String, name: String?, trust: Trust?, left: () -> Unit, begun: PasteBegun, progress: (Float) -> Unit): Opened {
        val source = resolve(id)
        // Out of a family folder or into one: a change family folders don't take on Android yet.
        refuseFamilyWrite(source.node.workspaceId)
        refuseFamilyWrite(workspaceOf(parentId))
        val checked = trust ?: trustForWrite()
        val prior = Prior.of(inFull(source).node, checked)
        if (source.isFolder) {
            val made = standing(begun, source.id, parentId) ?: createFolder(parentId, name ?: source.name, prior, source.metadata.attributes).also { begun.madeFolder(source.id, parentId, it.id) }
            val listed = list(source.id)
            repeat(listed.unread.size) { left() }
            for (child in listed.rows) {
                if (begun.hasFile(child.id, made.id)) continue
                if (contentOpens(child)) acrossInside(child.id, made.id, null, checked, left, begun, progress) else left()
            }
            return made
        }
        val version = source.node.currentVersion?.id
        if (version != null && !begun.asks(source.id, version)) throw changedSince()
        val directory = File(context.cacheDir, "copy-" + UUID.randomUUID())
        try {
            val file = File(directory, source.name)
            download(source.id, file, expectedVersionId = version) { progress(it / 2f) }
            val thumb = runCatching { thumbnail(source.id) }.getOrNull()
            return upload(file, name ?: source.name, source.metadata.mime, parentId, null, thumb, prior, source.metadata.attributes,
                copied = ownPhoto(source)) { progress(0.5f + it / 2f) }.also { begun.madeFile(source.id, parentId) }
        } finally {
            directory.deleteRecursively()
        }
    }

    private fun changedSince() = ApiError(409, "This item changed since you last saw it.", "stale")

    /* This person's own files, or a family folder of theirs: the places a move may cross between. Never a share. */
    private fun ownPlace(workspaceId: String): Boolean = isFamilyWorkspace(workspaceId) || workspaceId.equals(this.workspaceId, ignoreCase = true)

    /*
     * Whether Move may take `id` under `parentId`: within one drive always; across drives only between this person's own
     * files and their family's folders. Into or out of someone's share it is a Copy (the server refuses `moveOf` there).
     */
    fun mayMove(id: String, parentId: String, workspaceId: String? = null): Boolean {
        val item = workspaceId?.let { item(it, id) } ?: resolve(id)
        val parent = resolve(parentId)
        if (item.node.workspaceId.equals(parent.node.workspaceId, ignoreCase = true)) return true
        return ownPlace(item.node.workspaceId) && ownPlace(parent.node.workspaceId)
    }

    /*
     * A move between this person's own files and their family's folders, either way (the web's lib/drive/move-across.ts). Each is
     * a workspace with keys of its own, so the server can't re-parent across them: each file is read here at its current
     * version and uploaded under the destination's keys naming its source (`moveOf`), and the server deletes the source in
     * the transaction that completes the upload, or fails it `stale` and keeps it. Never both, never neither, and nothing
     * goes to the Trash. A folder is made at the destination, its files moved one by one, and the source folder goes to the
     * Trash once it holds only folders (never purged). Into or out of someone's share nothing moves. Older versions stay
     * behind and are deleted with the source (docs/families-shared-pool.md 3.8). Null for a file that landed but whose row
     * doesn't open here.
     */
    fun moveAcross(id: String, parentId: String, workspaceId: String? = null, begun: PasteBegun = PasteBegun(), progress: (Float) -> Unit = {}): Opened? = writing {
        val held = workspaceId?.let { item(it, id) } ?: resolve(id)
        val parent = resolve(parentId)
        if (held.node.workspaceId.equals(parent.node.workspaceId, ignoreCase = true)) throw ApiError(400, "Move it within one drive.")
        if (!ownPlace(held.node.workspaceId) || !ownPlace(parent.node.workspaceId)) throw Refused(MOVE_REFUSED_TITLE, SHARE_MOVE_REFUSED)
        // A family folder that may not be written now gives nothing up: checked before anything is read out of it.
        familyTarget(held.node.workspaceId)
        val source = servedNow(held)
        // Under a name free where it lands (the web's nextName): two "Trips" side by side can't be told apart.
        val taken = listedNow(parent.id, parent.node.workspaceId).rows.map { it.name }.toSet()
        try { moveTree(source, parent.id, UploadNames.freeName(source.name, taken), HashSet(), begun, progress) } finally { begun.triedOnce() }
    }

    /*
     * A folder's children as the server lists them now, never the catalogue, which may not have what another device added:
     * each opened by itself, with the ones that didn't said beside them, whatever older row of one is held here (`served`).
     */
    private fun listedNow(folderId: String, workspaceId: String): Listed =
        list(folderId, workspaceId, fresh = true, served = true).let { listed -> listed.copy(rows = listed.rows.filter { it.node.trashedAt == null }) }

    /* `item` as its folder serves it now, opened: what a move may take and have the server delete, never the row held here. */
    private fun servedNow(item: Opened): Opened {
        val ws = item.node.workspaceId
        val parent = item.node.parentId ?: throw Refused(MOVE_REFUSED_TITLE, SHARE_MOVE_REFUSED)
        var after: String? = null
        do {
            val page = api.children(parent, ws, after)
            page.children.firstOrNull { it.id == item.id && it.workspaceId == ws }?.let { row ->
                openFolder(page, ws)
                val family = isFamilyWorkspace(ws)
                val epoch = familyEpoch(ws)
                val opened = try { open(row, replace = true) } catch (error: Exception) { wholeFolders(error, ws, parent, family, epoch); throw ItemUnreadable() }
                return opened.takeIf { sameRecords(it.node, row) } ?: throw Refused(MOVE_REFUSED_TITLE, movedMeanwhile(item.name))
            }
            after = page.nextCursor
        } while (after != null)
        throw Refused(MOVE_REFUSED_TITLE, movedMeanwhile(item.name))
    }

    /* `taken`: the source folders made at the destination so far, so the last look knows each one it finds (`onlyFolders`). */
    private fun moveTree(source: Opened, parentId: String, name: String, taken: MutableSet<String>, begun: PasteBegun, progress: (Float) -> Unit): Opened? {
        if (!begun.knows(source.id)) throw AddedSince(addedMeanwhile(source.name))
        val prior = movePrior(source)
        if (source.isFolder) {
            val made = standing(begun, source.id, parentId) ?: createFolder(parentId, name, prior, source.metadata.attributes, moving = true).also { begun.madeFolder(source.id, parentId, it.id) }
            taken.add(source.id)
            // Every item is tried, as the web does: one that fails stays, with the folder, and the rest still move. Only no
            // answer or a signed-out session stops the walk: every other item would fail the same way.
            val failures = ArrayList<Exception>()
            val listed = listedNow(source.id, source.node.workspaceId)
            // One that doesn't open here has nothing to move by: it stays with the folder, and the rest go.
            for (shut in listed.unread) failures.add(folderStayed(source.name, 1).let { if (begun.knows(shut.id)) Refused(MOVE_REFUSED_TITLE, it) else AddedSince(it) })
            for (child in listed.rows) {
                try {
                    moveTree(child, made.id, child.name, taken, begun, progress)
                } catch (error: Exception) {
                    if (error is Unreachable || error is NotAuthenticated || error is java.io.IOException || error is SessionEnded) throw error
                    error.rethrowIfCancelled()
                    failures.add(error)
                }
            }
            // None of them fit: there is no more to say than of one, and what is left goes once there is room. What was added since
            // stays either way, and is said once the rest has gone.
            val failed = failures.filter { it !is AddedSince }
            if (failed.isNotEmpty() && failed.all { it is ApiError && it.status == 402 }) throw failed[0]
            if (failures.size == 1) throw failures[0]
            if (failures.isNotEmpty()) throw folderStayed(source.name, failures.size).let { if (failed.isEmpty()) AddedSince(it) else Refused(MOVE_REFUSED_TITLE, it) }
            if (!onlyFolders(source, taken)) throw Refused(MOVE_REFUSED_TITLE, folderStayed(source.name, 1))
            // Everything moved: the emptied folder goes to the Trash. Refused now (no answer, a key change), it only stays empty
            // where it was; the move itself happened, and is never reported as failed.
            runCatching { trash(source.id) }
            forgetMovedKept(source)
            return made
        }
        // A file without a version has nothing to move; one whose version changes from here on fails the move `stale`.
        val current = source.node.currentVersion ?: throw Refused(MOVE_REFUSED_TITLE, "“${source.name}” has no content yet, so it can’t move.")
        // Since it didn't fit: what was cut is gone from there, and the server would delete what is there now.
        if (!begun.asks(source.id, current.id, source.node.changeSeq)) throw Refused(MOVE_REFUSED_TITLE, movedMeanwhile(source.name))
        val directory = File(context.cacheDir, "move-" + UUID.randomUUID())
        try {
            val file = File(directory, source.name)
            // The bytes of the version named in `moveOf`, never a newer one a listing learned meanwhile.
            download(source.id, file, expectedVersionId = current.id, workspaceId = source.node.workspaceId) { progress(it / 2f) }
            val thumb = runCatching { thumbnail(source.id, source.node.workspaceId) }.getOrNull()
            val from = MoveOf(source.node.workspaceId, source.id, current.id, source.node.changeSeq)
            val moved = movingInto(source, parentId) {
                upload(file, name, source.metadata.mime, parentId, null, thumb, prior, source.metadata.attributes, copied = ownPhoto(source), moveOf = from) {
                    progress(0.5f + it / 2f)
                }
            }
            sourceMoved(source)
            return moved
        } catch (landed: Reservations.Landed) {
            // Completed: the server deleted the source with it, whatever this process can open of the new row.
            sourceMoved(source)
            return null
        } finally {
            directory.deleteRecursively()
        }
    }

    /*
     * A move's upload, its refusals told apart. Only an answer with `data.move` is about the file moved: it changed after it
     * was listed (a new version, renamed, trashed, moved), or another upload of it is running (`busy`); it stays, and so it
     * does while a manager of its family has paused this person's changes. Any other says the folder it goes into was
     * re-keyed since it was opened here: looked up again, once, and sealed afresh under the key it has now.
     */
    private fun movingInto(source: Opened, parentId: String, send: () -> Opened): Opened {
        var looked = false
        while (true) {
            try {
                return send()
            } catch (error: ApiError) {
                val stale = error.status == 409 && error.code == "stale"
                when {
                    stale && error.data?.opt("move") == true -> throw Refused(MOVE_REFUSED_TITLE, movedMeanwhile(source.name))
                    (stale && error.data?.opt("move") != null) || error.held -> throw Refused(MOVE_REFUSED_TITLE, error.message.orEmpty())
                    looked || !(stale || error is KeyChangeConflict || (error.status == 409 && error.data?.optBoolean("conflicted") == true)) -> throw error
                }
                looked = true
                val ws = resolve(parentId).node.workspaceId
                familyOf(ws)?.let { group -> catchUpFamily(group) }
                list(parentId, ws, fresh = true)
            }
        }
    }

    private fun forgetMovedKept(source: Opened) {
        val key = Offline.Key(source.id, source.node.workspaceId, familyOf(source.node.workspaceId))
        if (source.isFolder) { if (Offline.folder(context, key) != null) Offline.forgetFolder(context, key) else return }
        else if (Offline.isKept(context, key)) Offline.forget(context, key) else return
        Offline.changed()
    }

    /* The source a move's completion deleted: out of this phone's rows and its folder's listing at once. */
    private fun sourceMoved(source: Opened) {
        // Its kept copy was of the place it left: nothing stays recorded there (what landed is another item, kept when asked).
        forgetMovedKept(source)
        remove(source.node.workspaceId, source.id)
        source.node.parentId?.let { catalogueChildren[it]?.remove(source.id) }
        foldersChanged(listOf(source.node.parentId))
    }

    /*
     * How a moved record is signed, as a copy is: out of a family folder as its member list judges it (a former member's file
     * is re-sealed as the mover's), out of one's own files by the trust set. Without either, nothing moves.
     */
    /* How a copy of `source` is signed (the text editor's Save as a copy): as a move or a copy takes its records. */
    fun copyPrior(source: Opened): Prior = movePrior(source)

    /*
     * copyPrior for many items (Compress's walk): personal records judged under one trust snapshot, read once with its guard,
     * never a settings read per item; a family's as copyPrior does. A few hundred at a time: they are read back together.
     * `check`: asked before each, so a closed sheet stops it.
     */
    fun copyPriors(check: () -> Unit = {}): (List<Opened>) -> List<Prior> {
        val trust by lazy { trustForWrite() }
        return { sources ->
            sources.whole().map { source ->
                check()
                if (isFamilyWorkspace(source.node.workspaceId)) movePrior(source) else Prior.of(inFull(source).node, trust)
            }
        }
    }

    private fun movePrior(moved: Opened): Prior {
        val source = inFull(moved)
        val ws = source.node.workspaceId
        if (!isFamilyWorkspace(ws)) return Prior.of(source.node, trustForWrite())
        val metadata = familyPrior(FamilySync.metadataRecord(source.node), ws)
        val version = if (source.node.currentVersion != null) familyPrior(FamilySync.versionRecord(source.node), ws) else Integrity.UNCHECKED
        return Prior(metadata, version)
    }

    /*
     * Whether nothing is listed in a moved folder, at any depth, but folders this move made at the destination (`taken`; one
     * added since, or one that doesn't open here, is none of them): then it goes to the Trash. Only to the Trash:
     * a listing leaves out what was trashed inside it, and someone may add a file between the look and the trash, so
     * deleting it for good could take files nobody moved. Listed from the server, never the catalogue, which still holds
     * what just moved.
     */
    private fun onlyFolders(folder: Opened, taken: Set<String>): Boolean {
        val ws = folder.node.workspaceId
        val pending = ArrayDeque(listOf(folder.id))
        while (pending.isNotEmpty()) {
            val id = pending.removeFirst()
            var after: String? = null
            do {
                val page = api.children(id, ws, after)
                for (child in page.children) {
                    if (child.trashedAt != null) continue
                    if (!child.isFolder || child.id !in taken) return false
                    pending.add(child.id)
                }
                after = page.nextCursor
            } while (after != null)
        }
        return true
    }

    /* Opens a node by listing the folder it sits in, which opens the whole chain above: in the node's own workspace, a family's too. */
    private fun openAnywhere(node: NodeView): Opened? {
        nodes.row(node.workspaceId, node.id)?.let { return it }
        runCatching { node.parentId?.let { listChildren(it, node.workspaceId) } ?: listChildren(rootId) }
        return nodes.row(node.workspaceId, node.id) ?: runCatching { open(node) }.getOrNull()
    }

    /* Everything this account shared out: to people, and by link. */
    fun sharedByMe(): List<SharedByMe> {
        val (shares, links) = api.sharedByMe()
        return shares.map { (share, node) -> SharedByMe("share-" + share.id, openAnywhere(node), node, share, null) } +
            links.map { (link, node) -> SharedByMe("link-" + link.id, openAnywhere(node), node, null, link) }
    }

    /* Tests: runs before a walk lists each folder. */
    internal var beforeListed: ((String) -> Unit)? = null

    /*
     * Every file in a folder and its subfolders, not counting what is in the Trash, and what there didn't open: a folder among
     * those may hold more files, so nothing missing from `rows` is then known to have left.
     */
    internal fun filesUnder(folderId: String): Listed {
        val out = ArrayList<Opened>()
        val unread = ArrayList<NodeView>()
        val pending = ArrayDeque(listOf(folderId))
        val seen = HashSet<String>()
        while (pending.isNotEmpty()) {
            val id = pending.removeFirst()
            if (!seen.add(id)) continue
            beforeListed?.invoke(id)
            val listed = list(id)
            unread.addAll(listed.unread)
            for (child in listed.rows) {
                if (child.node.trashedAt != null) continue
                if (child.isFolder) pending.add(child.id) else if (child.node.currentVersion != null) out.add(child)
            }
        }
        return Listed(out, unread)
    }

    /*
     * Whether a kept item this device holds no opened row of is gone: in the Trash, or deleted as its tombstone said, as far as
     * this device knows, else by the server's own answer for it (`ask`), its 404 or that it is in the Trash. A row that doesn't
     * open, a listing without it and a request that failed say nothing, and what is kept stays.
     *
     * While the server refuses a whole drive or share, it answers 404 for everything in it. So after a first 404 the drive is
     * asked for, and the shares for an item of one: a share the server no longer lists has ended, and what was kept from it
     * goes. Then the item once more, now that what it is in is served. A drive answered without a key for this account isn't
     * served, and nor is one answered as another drive than this vault opened, whose items are no share's: neither takes
     * anything. A question without an answer throws (`answer`), to be asked again.
     */
    internal fun keptGone(workspaceId: String, id: String, folder: Boolean, ask: Boolean = true): Boolean {
        heldNode(workspaceId, id)?.let { return it.trashedAt != null }
        if (removed(workspaceId, id) || (id in cataloguePurged && workspaceId.equals(ownWorkspaceId, ignoreCase = true))) return true
        return ask && saidGone(workspaceId, id, folder)
    }

    /* The server's part of `keptGone`: its 404 for the item, what it is in served, and the item once more. */
    private fun saidGone(workspaceId: String, id: String, folder: Boolean): Boolean {
        if (!answersGone(workspaceId, id, folder)) return false
        // The grant is read here, where one that doesn't read is no answer: GrantView reads it only when it is asked for.
        val own = answer { api.workspace().also { it.grant?.grant } }
        if (own.grant == null || !own.workspaceId.equals(ownWorkspaceId, ignoreCase = true)) return false
        val mine = workspaceId.equals(own.workspaceId, ignoreCase = true)
        if (!mine && answer { api.sharedWithMe() }.none { it.workspaceId.equals(workspaceId, ignoreCase = true) }) return true
        return answersGone(workspaceId, id, folder)
    }

    /*
     * Whether the server says that this drive's item is deleted for good, asked as `saidGone` asks: refusing the drive, it says so
     * of everything in it, so the feed is asked for and the item once more. One in the Trash answers, or throws 409 `trashed`.
     */
    private fun deletedForGood(id: String): Boolean {
        fun missing(ask: () -> Unit) = try { answer(ask); false } catch (_: NotFound) { true }
        // Not known here is whether it was a file, and each of the two answers 404 for one of the other kind.
        fun gone() = missing { api.children(id, workspaceId, null) } && missing { api.versions(id, workspaceId) }
        if (!gone()) return false
        askingDrive(workspaceId) { answer { api.changes(workspaceId, 0, 1) } }
        return gone()
    }

    /*
     * What stopped a new file on its way into `folder`: `error`, or that the folder is gone or in the Trash, by the server's own
     * answers now, never by a row held here. A family's is asked about beside `root`, its drive's top folder as its check just
     * found it: a drive refused as a whole answers 404 for everything in it. No certain answer: `error`, which may be tried again.
     * Told meanwhile that this version is no longer served (426): that, and nothing more is asked.
     */
    fun intoFolder(error: Exception, workspaceId: String, folder: String, root: String? = null): Exception {
        val asked = error is NotFound || error is ApiError && (error.status == 500 || error.code == "trashed" || error.code == "parent-trashed")
        var tooOld: ApiError? = null
        val gone = asked && said {
            try {
                if (root == null) saidGone(workspaceId, folder, folder = true)
                else answersGone(workspaceId, folder, folder = true) && !answersGone(workspaceId, root, folder = true) && answersGone(workspaceId, folder, folder = true)
            } catch (refused: ApiError) {
                if (refused.status == 426) tooOld = refused
                throw refused
            }
        }
        return tooOld ?: if (gone) FolderGone() else error
    }

    /* The server's own answer. A 404 that isn't, or one that doesn't read, is none, as when nothing came: asked again later. */
    private fun <T> answer(ask: () -> T): T = try {
        ask()
    } catch (gone: NotFound) {
        gone.answered()
        throw gone
    } catch (_: JSONException) {
        throw Unreachable()
    }

    /* Whether the server answers for this very item that it isn't there, or is in the Trash; any other failure throws. */
    private fun answersGone(workspaceId: String, id: String, folder: Boolean): Boolean = try {
        answer { if (folder) api.children(id, workspaceId, null) else api.versions(id, workspaceId) }
        false
    } catch (_: NotFound) {
        true
    } catch (error: ApiError) {
        if (error.status == 409 && error.code == "trashed") true else throw error
    }

    /*
     * How a file kept out of a share, or something open out of one, stopped being shared, asked as `keptGone` asks; null while
     * the server doesn't say so. A row held here is only as the share was last listed, so it doesn't decide: it may be shared by
     * itself and with a folder above it. In its owner's Trash no share opens it either, but a file's versions are served from
     * there: with `trash`, asked what is in it, the server says so.
     */
    fun sharedItemEnd(workspaceId: String, id: String, folder: Boolean, trash: Boolean = true): SharedEnd? = when {
        said { saidGone(workspaceId, id, folder) } -> SharedEnd.GONE
        trash && !folder && said { inTrash(workspaceId, id) } -> SharedEnd.TRASHED
        else -> null
    }

    /* How an item stopped being shared: `TRASHED`, its owner may bring it back, and what is kept of it stays. */
    enum class SharedEnd { GONE, TRASHED }

    /* Only the server's own 409: a file that is there is answered 404, as no folder. */
    private fun inTrash(workspaceId: String, id: String): Boolean = try {
        answer { api.children(id, workspaceId, null) }
        false
    } catch (error: ApiError) {
        if (error.status == 409 && error.code == "trashed") true else throw error
    }

    /* No answer says nothing. */
    private fun said(ask: () -> Boolean): Boolean = try {
        ask()
    } catch (_: NotFound) {
        false
    } catch (_: ApiError) {
        false
    } catch (_: Unreachable) {
        false
    }

    /*
     * Opens a kept folder for its job, which runs without the app: one of this drive's
     * through the tree; one kept out of a share through that share, walking down from its
     * root. Null when the share is no longer received (its copies are then removed).
     */
    fun openKeptFolder(id: String, shareRoot: String?): Opened? {
        if (shareRoot == null) return resolve(id)
        val mount = mountShares().firstOrNull { it.share.node.id == shareRoot } ?: return null
        nodes.row(mount.share.workspaceId, id)?.let { return it }
        if (mount.root == null) throw mount.refusal()
        val pending = ArrayDeque(listOf(shareRoot))
        var steps = 0
        while (pending.isNotEmpty() && steps++ < 2_000) {
            for (child in listChildren(pending.removeFirst())) {
                if (child.id == id) return child
                if (child.isFolder) pending.add(child.id)
            }
        }
        throw NotFound("This folder is no longer in the share.")
    }

    /*
     * Keeps a folder: every file in it and its subfolders comes down (what is already here
     * stays), and a file no longer in it (moved out, trashed, deleted) leaves the phone. A
     * file that fails on its own (not the network) is recorded with a wait before its next
     * try (KeepRules) and the rest of the folder is kept. Progress is by bytes, with how
     * many files are done of how many. A folder gone from the drive takes its files with it.
     * A family folder's is recorded as that family's and read by its own feed (FamilyKeeps).
     */
    fun keepFolder(folder: Opened, shareRoot: String? = null, epochAt: Long? = null, progress: (fraction: Float, done: Int, total: Int) -> Unit = { _, _, _ -> }) {
        // The family folder's invalidation count before anything was checked (a job's, before its check of the family: `epochAt`):
        // every record below is made only while it stands.
        val epoch = epochAt ?: familyEpoch(folder.node.workspaceId)
        startKept()
        val family = keptFor(folder)
        val key = Offline.Key(folder.id, folder.node.workspaceId, family?.groupId)
        // A family's in the Trash leaves by its feed's word (familyFolderStale, FamilyKeeps.run), never by a row alone.
        if (folder.node.trashedAt != null) { if (family == null) Offline.forgetFolder(context, key); return }
        val reading = if (family != null) familyReading(folder, family.groupId) else null
        val seq = reading?.index?.cursor ?: 0
        // Recorded under the lock a family's proof purges kept copies under, and its removal deletes them under: never after
        // a proof or a removal that already ran.
        recordingKept(folder, family, epoch) { Offline.rememberFolder(context, folder, shareRoot, family, seq) }
        // What left a family's goes first, while the check its feed was read under is the latest.
        reading?.forgetWhatLeft(key)
        val listed = if (reading != null) Listed(reading.files, reading.unread) else filesUnder(folder.id)
        val files = listed.rows
        val bytes = files.sumOf { it.size ?: 0L }.coerceAtLeast(1L).toDouble()
        var doneBytes = 0L
        var doneFiles = 0
        val failures = Offline.failures(context).filter(key::brought).associateBy { it.fileId }
        val now = System.currentTimeMillis()
        progress(0f, 0, files.size)
        for (file in files) {
            val size = file.size ?: 0L
            val failure = failures[file.id]
            // A file still waiting after a failure is left for later; it counts as done for the bar.
            if (KeepRules.due(failure, now)) try {
                keepDownloaded(file, via = folder.id, epochAt = epoch, seq = seq) { f -> progress(((doneBytes + f * size) / bytes).toFloat().coerceIn(0f, 1f), doneFiles, files.size) }
                if (failure != null) Offline.clearFailure(context, key.copy(id = file.id))
            } catch (error: Exception) {
                if (KeepRules.failsTheJob(error)) throw error
                // An exception's message can carry a file name or path: only its type is logged.
                android.util.Log.w("HushOSOffline", "keeping ${file.id} in ${folder.id} failed: ${error.javaClass.name}")
                val failed = KeepRules.failed(failure, file.id, folder.id, file.name, error.message ?: "It didn’t download.", System.currentTimeMillis())
                    .copy(workspaceId = key.workspaceId, groupId = key.groupId)
                recordingKept(folder, family, epoch) { Offline.recordFailure(context, failed) }
            }
            doneBytes += size
            doneFiles++
            progress((doneBytes / bytes).toFloat().coerceIn(0f, 1f), doneFiles, files.size)
        }
        // What doesn't open here can't be kept: the folder says so, as of any file that couldn't be, unless an earlier copy is here.
        // It waits for nothing: the first run that finds it open keeps it.
        for (node in unsaid(key, listed.unread)) {
            val failed = com.hushos.app.data.drive.KeepFailure(node.id, folder.id, UNREADABLE_NAME, ItemUnreadable().message!!, 1, 0L, key.workspaceId, key.groupId)
            recordingKept(folder, family, epoch) { Offline.recordFailure(context, failed) }
        }
        if (family != null) return
        val left = leftFolder(folder, listed)
        for (entry in Offline.entries(context).filter { key.brought(it) && left(it) }) Offline.forget(context, entry.key)
        val ids = (files.map { it.id } + listed.unread.map { it.id }).toSet()
        for (gone in Offline.failures(context).filter { key.brought(it) && it.fileId !in ids }) Offline.clearFailure(context, Offline.Key(gone.fileId, gone.workspaceId))
    }

    /*
     * Whether a file kept with a folder is no longer in it (moved out, trashed or deleted), by what the folder holds now. Never
     * one that only doesn't open; and while a folder in it doesn't, which may hold the file, only one that is itself gone. In
     * this account's own drive not by the walk alone either: a sync or a write may have moved the file from a folder still to be
     * walked to one walked already (`isElsewhere`). The sets are built once, for every entry of the walk.
     */
    private fun leftFolder(folder: Opened, listed: Listed, ask: Boolean = true): (Offline.Entry) -> Boolean {
        val workspaceId = folder.node.workspaceId
        val own = workspaceId.equals(ownWorkspaceId, ignoreCase = true)
        val there = HashSet<String>(listed.rows.size + listed.unread.size)
        listed.rows.mapTo(there) { it.id }
        listed.unread.mapTo(there) { it.id }
        val whole = listed.unread.none { it.isFolder }
        return { entry -> entry.id !in there && ((whole && (!own || isElsewhere(entry.id, folder.id))) || keptGone(workspaceId, entry.id, folder = false, ask = ask)) }
    }

    /*
     * Whether this account's drive has an item in the Trash, or outside `folderId` at any depth, by the rows' own words for where
     * they are: a row is never between two folders, as it is in their lists while a move is filed. Under the lock a sync files
     * under, which may bring a file's move and one of the folder it left. Not said of an item with no row here.
     */
    private fun isElsewhere(id: String, folderId: String): Boolean = synchronized(syncLock) {
        if (catalogueState != CatalogueState.READY) return false
        var at = heldNode(workspaceId, id) ?: return false
        repeat(256) {
            if (at.trashedAt != null) return true
            val parent = at.parentId ?: return true
            if (parent == folderId) return false
            at = heldNode(workspaceId, parent) ?: return false
        }
        false
    }

    /* What in a kept folder doesn't open here, with neither an earlier copy kept nor the failure recorded: still to be said. */
    internal fun unsaid(folder: Offline.Key, unread: List<NodeView>): List<NodeView> {
        if (unread.isEmpty()) return unread
        val said = HashSet<String>()
        Offline.failures(context).filter(folder::brought).mapTo(said) { it.fileId }
        Offline.entries(context).filter { folder.copy(id = it.id).names(it) }.mapTo(said) { it.id }
        return unread.filter { it.id !in said }
    }

    /*
     * Whether a kept folder differs from what is on the phone: a file missing, renamed or out of date
     * (unless it failed and is still waiting), one that left it, or the folder gone. A shared
     * folder this session hasn't opened is looked at through its share.
     */
    fun keptFolderStale(id: String, shareRoot: String? = null): Boolean {
        val folder = item(id) ?: if (shareRoot != null) runCatching { openKeptFolder(id, shareRoot) }.getOrElse { return false } ?: return true
            // One that doesn't open here has nothing to fetch, and is no news until it is in the Trash.
            else return nodes.unread(workspaceId, id)?.let { it.trashedAt != null } ?: true
        if (folder.node.trashedAt != null) return true
        val listed = runCatching { filesUnder(id) }.getOrElse { return false }
        val key = Offline.Key(id, folder.node.workspaceId)
        if (keptDiffers(key, listed.rows) || unsaid(key, listed.unread).isNotEmpty()) return true
        val left = leftFolder(folder, listed, ask = false)
        return Offline.entries(context).any { key.brought(it) && left(it) }
    }

    /* Whether any of a kept folder's `files` is to be kept again: not here, another version or name, and not waiting after a failure. */
    internal fun keptDiffers(folder: Offline.Key, files: List<Opened>): Boolean {
        val failures = Offline.failures(context).filter(folder::brought).associateBy { it.fileId }
        val came = Offline.entries(context).filter(folder::brought).associateBy { it.id }
        val now = System.currentTimeMillis()
        return files.any { file -> came[file.id].let { it == null || !keptAsIs(it, file) } && KeepRules.due(failures[file.id], now) }
    }

    /*
     * Keeps a file: downloads its current version into the offline store and records it (with the kept folder it came with, if
     * any). `epochAt`, `seq`: the family folder's invalidation count from before its check, and how far its feed was read.
     */
    fun keepDownloaded(item: Opened, via: String? = null, epochAt: Long? = null, seq: Int = 0, progress: (Float) -> Unit = {}) {
        // The family folder's invalidation count before its check, so a removal or a refusal from here on keeps nothing.
        val epoch = epochAt ?: familyEpoch(item.node.workspaceId)
        val family = keptFor(item)
        val key = Offline.Key(item.id, item.node.workspaceId, family?.groupId)
        val versionId = item.node.currentVersion?.id ?: throw ApiError(400, "Only files can be kept downloaded.")
        val place = KeptPlace.of(item.node.workspaceId, item.id, versionId, family?.groupId) ?: throw Refused("Couldn’t keep it", "This file can’t be kept on this phone.")
        startKept()
        // Renamed elsewhere, its version is already here under its old name: recording it is enough, nothing comes down.
        if (!Offline.isHere(context, key, item)) try {
            KeptLists.whileComing(place) { bringSealed(item, place, family, epoch, progress) }
        } catch (error: Exception) {
            // A first keep that failed is nobody's to resume: its partial goes. A kept file's stays for the next refresh.
            synchronized(familyCopiesLock) { if (!Offline.isKept(context, key)) Offline.dropUnrecorded(context, key, versionId) }
            throw error
        }
        // The phone may have been wiped while this came down (signed out, or removed from the account):
        // a copy finished after that is not this phone's to keep any more, so it goes at once.
        if (!stillThisAccount()) throw NotAuthenticated()
        beforeKeptRecorded?.invoke()
        // Recorded under the lock a family's proof purges kept copies under, and its removal deletes them under: a folder
        // proven a family's while this came down (a share's) keeps nothing of it, nor does a family let go of meanwhile, and
        // a proof or a removal after this finds the entry and the bytes.
        synchronized(familyCopiesLock) {
            try {
                recordingKept(item, family, epoch) { Offline.remember(context, item, via, family, seq) }
            } catch (error: Exception) {
                // A copy already kept stays (a refusal is no removal, nor is a session's end); only what this brought goes. A
                // share's folder proven a family's keeps nothing of it.
                if (family == null && isFamilyWorkspace(item.node.workspaceId)) Offline.forget(context, key) else Offline.dropUnrecorded(context, key, versionId)
                throw error
            }
        }
    }

    /* A file's object as the server has it, put in its place with the card that opens it. Nothing readable is written. */
    private fun bringSealed(item: Opened, place: KeptPlace, family: Offline.Family?, epoch: Long, progress: (Float) -> Unit) {
        val kept = KeptLists.sealed(context) ?: throw KeptUnsure(KeptDoubt.UNREADABLE)
        var made: File? = null
        val opened = download(item.id, kept.store.folder(place), expectedVersionId = place.versionId, workspaceId = item.node.workspaceId,
            familyEpochAt = if (family == null) null else epoch, sweptToo = false, progress = progress,
            sealed = { content -> kept.store.partial(place, content, coming = KeptLists::isComing).also { made = it } })
        val control = RunControl(com.hushos.core.toolWatchdogMillis(), null)
        try {
            kept.store.place(CopyCard(opened.content, item.name, item.metadata.mime, item.metadata.modified, sealedHere = false), place, kept.key, control) { requireKeepStands(item, family, epoch) }
        } catch (error: CoreException.Sealed) {
            // Pieces of two tries that don't fit, or damage on the way: the next try starts from nothing.
            made?.delete()
            throw error
        } finally { control.finish() }
    }

    /*
     * What is kept is ready to be kept in: its key, the lists of earlier versions sealed, and what a stop left finished
     * (KeptLists.start). Once per process and session; the first time in an account it asks the server. Not with `asking` off:
     * what needs its answer waits for a start that may ask.
     */
    internal fun startKept(asking: Boolean = true): KeptStore.Recovered? = KeptLists.start(context, api.session.userId, api.session.token, ledgerGeneration, unlockAccount(), served = {
        if (!asking) throw Unreachable()
        try {
            // One gets made for an account that has none. Then as the server has it now, never the one held here.
            settingsKeyForSave()
            Auth.settings(context, api.session).key ?: throw AuthFailure("Your settings key is missing. Sign in again.")
        } catch (error: Exception) {
            // No answer: the keep waits for a connection, as for the file itself. The account's own calls say it their way.
            if (error is java.io.IOException || error is com.hushos.app.data.account.AuthUnreachable) throw Unreachable()
            throw error
        }
    })?.also { purgeKeptShares() }

    /*
     * What an earlier HushOS kept readable is sealed (KeptReadable), behind the first screen too, and one run of it at a time. The
     * ids of those to be fetched again, as any missing one is.
     */
    internal fun sealKept(): Set<String> {
        startKept()
        val key = KeptLists.sealed(context)?.key ?: return emptySet()
        if (!sealingKept.compareAndSet(false, true)) return emptySet()
        try { return com.hushos.app.data.drive.KeptReadable.seal(context, KeptLists.store(context, api.session.userId, ledgerGeneration) { !closed }, key) } finally { sealingKept.set(false) }
    }
    private val sealingKept = java.util.concurrent.atomic.AtomicBoolean()

    /*
     * Where a copy of `item` opened for the viewer, another app or Send a copy goes: a family file's under its family
     * folder's, a received share's under its workspace's (both deleted whole by a removal or a proof, whatever this
     * process remembers), this account's own under opened/<node>. Null when the workspace id can't name a folder.
     */
    fun openedCopyFolder(item: Opened): File? = openedCopyFolder(item.node.workspaceId, isFamilyWorkspace(item.node.workspaceId))

    internal fun openedCopyFolder(ws: String, family: Boolean): File? {
        return when {
            family -> FamilyCopies.folder(context.cacheDir, ws)
            ownWorkspaceId?.equals(ws, ignoreCase = true) == true -> File(context.cacheDir, "opened")
            else -> ShareCopies.folder(context.cacheDir, ws)
        }
    }

    /*
     * The one gate a family write's reply passes before it touches the cache, the ledger's rows or the screens (creates,
     * uploads, new versions and their name, renames, moves, restores and Undo), in this order: the write's own count (its
     * folder let go of since it began: a removal, a fork, a refusal, route 25 no longer listing it, said in the family's
     * words), then the session (ended: nothing more lands). Callers then apply the newer-row rule and only then open, keep
     * or show anything. Under familyCopiesLock, the lock a forget takes.
     */
    internal fun requireWriteStands(workspaceId: String) {
        if (!isFamilyWorkspace(workspaceId) || WriteIntent.decision(workspaceId) != true) return
        val began = WriteIntent.epoch(workspaceId) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        familyWordsSince(workspaceId, began)?.let { throw FamilyFailure(it) }
        if (closed) throw SessionEnded()
    }

    /* A write's own refusal before anything was sent (the final gate's), told apart from the network's. */
    private fun <T> refusedHere(body: () -> T): T = try {
        body()
    } catch (refused: Exception) {
        // A check of the family still running: nothing was refused, and the parts wait for it (UploadFinish).
        if (refused is GuardLate) throw refused
        if (refused is GuardUnsaved || refused is FamilyFailure || refused is FamilyUnavailable || refused is SessionEnded) throw UploadFinish.RefusedHere(refused)
        throw refused
    }

    /* Whether this phone still holds this vault's account: a session for it, and its data recorded as its. */
    private fun stillThisAccount(): Boolean =
        Shared.session(context)?.token == api.session.token &&
            AccountStore.of(context).owner()?.equals(api.session.userId, ignoreCase = true) == true

    /* Brings the named kept files up to their current version (replaced elsewhere: fetched again; trashed: forgotten); returns the ids that failed. */
    /*
     * Brings kept copies up to the current version; returns the ones that could not be, with why.
     * A file gone from this account's drive loses its copy: trashed, purged (its tombstone), or a 404 for it when
     * nothing this phone holds names it (its tombstone went by once). One whose row doesn't open any more keeps it.
     * A file kept out of a share this session has not opened is left alone until it is.
     */
    fun refreshOffline(ids: Collection<String>, progress: (String, Float) -> Unit = { _, _ -> }): Map<String, Exception> {
        val failed = HashMap<String, Exception>()
        val own = workspaceId
        for (entry in Offline.entries(context).filter { it.id in ids }) {
            // A family's by its own folder's feed alone, never as this drive's or a share's (FamilyKeeps).
            if (entry.family != null) {
                try {
                    refreshFamilyKept(entry) { progress(entry.id, it) }
                } catch (error: Exception) {
                    android.util.Log.w("HushOSOffline", "refreshing the kept copy of ${entry.id} failed: ${error.javaClass.name}")
                    failed[entry.id] = error
                }
                continue
            }
            // An entry from before its workspace was recorded may be this drive's or a share's: what this drive holds of it is
            // proof, and what it answers to a request isn't (a share's file asked for there is a 404 too).
            val mine = (entry.workspaceId ?: own) == own
            val item = nodes.row(entry.workspaceId ?: own, entry.id) ?: if (!mine) null
                else runCatching { resolve(entry.id) }.getOrNull()?.takeIf { entry.workspaceId == null || it.node.workspaceId == entry.workspaceId }
            if (item == null) {
                if (mine && runCatching { keptGone(own, entry.id, folder = false, ask = entry.workspaceId != null) }.getOrDefault(false)) Offline.forget(context, entry.key)
                continue
            }
            Offline.recordWorkspace(context, item)
            if (item.isFolder || item.node.trashedAt != null) {
                if (item.node.workspaceId == (entry.workspaceId ?: own)) Offline.forget(context, entry.key)
                continue
            }
            if (keptAsIs(entry, item)) continue
            try {
                keepDownloaded(item) { progress(entry.id, it) }
            } catch (error: Exception) {
                android.util.Log.w("HushOSOffline", "refreshing the kept copy of ${entry.id} failed: ${error.javaClass.name}")
                failed[entry.id] = error
            }
        }
        return failed
    }

    /*
     * The 24 words again, for someone the phone has just checked (PhraseCheck), with the recovery key they were read from
     * (the kit file's) and whether the server has them as saved: all of this vault's account, whoever is signed in by now.
     */
    fun recoveryPhrase(@Suppress("UNUSED_PARAMETER") pass: com.hushos.app.data.account.PhrasePass): OwnPhrase {
        val (recovery, confirmed) = Auth.recoveryBackup(api.session)
        return OwnPhrase(recoveryPhrase(api.session.userId, unlockAccount(), Auth.recoveryEnvelope(recovery)), recovery, confirmed, api.session)
    }
    /* `session`: the one they were read under, which they are recorded as saved under. */
    class OwnPhrase(val phrase: String, val recovery: JSONObject, val confirmed: Boolean, val session: Shared.Session)

    /* The workspace a node lives in: a share's subtree belongs to the granter's. */
    internal fun workspaceOf(nodeId: String): String = nodes.find(nodeId)?.node?.workspaceId ?: familyNodes[nodeId] ?: workspaceId

    /*
     * A share as received, with its root opened under the key the granter sealed to this identity; `trust` when
     * the granter's key kept it shut, `refused` when `error` is a sentence for people (a refused share, a later format).
     */
    /*
     * `familyVerified`: for a share made from a family folder, whether its maker's record holds (familyRecordHolds); null for
     * any other share, whose row shows the item's own mark.
     */
    data class ShareMount(val share: ShareView, val root: Opened?, val error: String?, val trust: GranterTrust? = null, val refused: Refused? = null,
        val familyVerified: Boolean? = null) {
        val explained: Boolean get() = refused != null

        /* What a person hears who asked for something in it and it isn't open: why, in its own words where it has them. */
        fun refusal(): Refused = refused ?: trust?.message?.let { Refused("Couldn’t open", it) } ?: ItemUnreadable()
    }

    /* What is shared with this account, by when it was asked for: `number` counts every ask of this process, whichever session's. */
    class ShareList(val number: Int, val mounts: List<ShareMount>)

    /* A list being taken in, or taken in: whoever has an older one waits for it, never the other way round. */
    private class Taking(val number: Int) { val list = java.util.concurrent.CompletableFuture<ShareList>() }
    private class Overtaken : Exception()
    private val sharesLock = Any()
    /* The newest list answered. Guarded by `sharesLock`. */
    private var sharesTaken: Taking? by Held(null)

    fun mountShares(): List<ShareMount> = listShares().mounts

    /*
     * The shares, asked for now and taken in, in the order they were asked for. One that a later one overtook, on its way or
     * while its people are looked up, puts none of its rows or keys here from then on: whoever asked for it gets the later list,
     * which says more than it asked. The later one waits for nothing of it.
     */
    fun listShares(): ShareList {
        val mine = Taking(sharesAsked.incrementAndGet())
        val shares = api.sharedWithMe()
        synchronized(sharesLock) { if ((sharesTaken?.number ?: 0) < mine.number) sharesTaken = mine }
        val list = runCatching {
            try {
                ShareList(mine.number, takeIn(shares, mine))
            } catch (_: Overtaken) {
                val newer = synchronized(sharesLock) { sharesTaken!! }
                try { newer.list.get() } catch (error: java.util.concurrent.ExecutionException) { throw error.cause ?: error }
            }
        }
        list.fold(mine.list::complete, mine.list::completeExceptionally)
        return list.getOrThrow()
    }

    /* `change` to what this vault holds of the shares, while no later list than `mine` is here. */
    private fun <T> asNewest(mine: Taking, change: () -> T): T = synchronized(sharesLock) { if (sharesTaken !== mine) throw Overtaken() else change() }

    /* The ends of shares' envelopes that didn't open here. */
    private val sharesShut = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    private fun takeIn(shares: List<ShareView>, mine: Taking): List<ShareMount> {
        if (shares.isEmpty()) return emptyList<ShareMount>().also { asNewest(mine) { shareRoles = emptyList() } }
        val own = workspaceId
        var identities = identities()
        // This account's keys as the server has them now, once a share didn't open.
        var renewed: Result<List<IdentityKeys>>? = null
        // The settings read once for the whole list, and one verdict per granter and the full identity served (MountPass).
        // Read up front, so settings that can't be had (offline, rolled back, signed out) fail the listing as before.
        val pass = MountPass().apply { settings = loadSettings() }
        return shares.map { share ->
            runCatching {
                // Before any key is opened: a share into this account's own drive, or for a node of another workspace, is refused.
                checkShare(share, own)
                // And one into a family's folder (proven, let go of, or held by a barrier still up): a family's items open
                // only through its area ledger, never under a key a share hands over. A member list's word alone outlasts
                // nothing: once that family's guard is stored, a share it named mounts as any other.
                val target = share.workspaceId.lowercase()
                if (shareIntoFamily(target)) throw ShareRefused("This share could not be checked.")
                checkSuite(share.node.envelopeSuite)
                val name = share.granterName.ifEmpty { share.granterEmail }
                val granter = try {
                    trustGranter(share, explicit = false, pass = pass)
                } catch (_: GuardUnreadable) {
                    throw GranterTrust.Unchecked()
                }
                fun open() = openShare(base64urlDecode(share.shareEnvelope), granter, name, identities,
                    ShareContext(share.workspaceId, share.node.id, share.keyEpoch, api.session.userId, share.granterId))
                val key = try { open() } catch (shut: Exception) {
                    // Sealed to keys another device gave this account since? Asked once a listing, and once for each envelope that doesn't open.
                    val end = share.shareEnvelope.takeLast(64)
                    if (end in sharesShut) throw shut
                    val now = (renewed ?: runCatching { servedIdentityKeys(); identities() }.also { renewed = it }).getOrElse { error ->
                        // No answer costs only what doesn't open: the rest is listed all the same.
                        throw if (error is NotAuthenticated || error is SessionEnded) error else shut
                    }
                    // A later listing asks for itself.
                    asNewest(mine) {}
                    try {
                        if (now[0].keyVersion == identities[0].keyVersion) throw shut
                        identities = now
                        open()
                    } catch (still: Exception) {
                        sharesShut.add(end)
                        throw still
                    }
                }
                // While a key change runs: the folder's key from before, sealed by the same granter and checked the same way,
                // for what inside it still has the old one. One that doesn't open costs only that: never the share.
                val before = share.prevKeyEpoch?.takeIf { it != share.keyEpoch }?.let { epoch ->
                    share.prevShareEnvelope?.let { envelope ->
                        runCatching {
                            epoch to openShare(base64urlDecode(envelope), granter, name, identities,
                                ShareContext(share.workspaceId, share.node.id, epoch, api.session.userId, share.granterId))
                        }.getOrNull()
                    }
                }
                val metadata = metadataOpen(MetadataContext(share.node.workspaceId, share.node.id, share.node.metadataVersion), key, base64urlDecode(share.node.metadataEnvelope))
                // Kept under the granter's workspace only (NodeCache.adoptShare). The root's parent is the granter's and
                // opens nothing here: it stays out of the parents index, which a share naming one of this drive's ids would rewrite.
                val row = openedRow(share.node, metadata, key, familyState.alike)
                beforeKept?.invoke(target)
                // Checked again where it is kept, under the lock a family's proof, a forget and a session's end take: a
                // family proven, let go of or held meanwhile (while the granter was judged) gets nothing of the share.
                val kept = synchronized(familyCopiesLock) {
                    if (closed) throw SessionEnded()
                    if (shareIntoFamily(target)) throw ShareRefused("This share could not be checked.")
                    asNewest(mine) { nodes.adoptShare(share, own, row, key, before) }
                }
                // A family's share: its maker's record checked against them as this phone trusts them (never the key it carries).
                val verified = share.family?.let { family ->
                    try {
                        familyRecordHolds(share, family, granter, pass, identities)
                    } catch (error: Exception) {
                        if (error is NotAuthenticated || error is Unreachable || error is SessionEnded) throw error
                        false
                    }
                }
                ShareMount(share, kept, null, familyVerified = verified)
            }.getOrElse {
                if (it is NotAuthenticated || it is Unreachable || it is SessionEnded || it is Overtaken) throw it
                ShareMount(share, null, it.message ?: "This share could not be opened.", it as? GranterTrust, refused = it as? Refused)
            }
        }.also { mounts -> asNewest(mine) { shareRoles = mounts.mapNotNull { mount -> mount.root?.let { it to mount.share.role } }.sortedBy { it.second != "viewer" } } }
    }

    fun item(id: String): Opened? = nodes.find(id)

    /* Whether a row of this drive by this id is here, not in the trash, and doesn't open: it is somewhere, and this phone can't show it. */
    fun holdsClosed(id: String): Boolean = ownWorkspaceId?.let { nodes.unread(it, id) }?.let { it.trashedAt == null } == true

    /* A row by its workspace and id: never another workspace's row that has the same id (a personal file, a share). */
    fun item(workspaceId: String, id: String): Opened? =
        nodes.entry(workspaceId, id)?.takeIf { it.ledger || !isFamilyWorkspace(workspaceId) }?.row

    /* The row while it is live: neither it nor a folder above it in the trash (NodeCache.live); in `workspaceId` when given. */
    fun liveItem(id: String, workspaceId: String? = null): Opened? =
        nodes.live(id, workspaceId) { ws, folder -> if (ws == ownWorkspaceId) catalogueParents[folder] else null }

    /* Whether this device holds a row for `id` at all, live or trashed; in `workspaceId` when given. */
    fun holds(id: String, workspaceId: String? = null): Boolean = (if (workspaceId != null) nodes.row(workspaceId, id) else nodes.find(id)) != null

    /* Whether the server said this workspace's node `id` is gone since this device last held it (NodeCache.remove). */
    fun removed(workspaceId: String, id: String): Boolean = nodes.gone(workspaceId, id)

    /* This account's own workspace once opened, without asking the server. */
    val ownWorkspaceId: String? get() = workspace?.workspaceId

    /* A folder's name for "Was in …": the top folder is Files, as the tab calls it. */
    fun folderName(id: String?): String? {
        val folder = nodes.find(id ?: return null) ?: return null
        return if (folder.node.parentId == null) "Files" else folder.name
    }

    /* Below a received share, a node a key change hasn't reached whose folder's key from before couldn't be opened here. */
    private class OldKeyNotHeld : Exception("This item is waiting for a key change to reach it.")

    /*
     * The key a node is wrapped under at `epoch` (its own parent epoch, or the one its previous key was): its parent's in
     * the same workspace, or this account's workspace key for its own root only.
     */
    internal fun parentKeyFor(node: NodeView, epoch: ULong = node.parentKeyEpoch): ByteArray {
        val parentId = node.parentId ?: node.workspaceId
        val mine = node.workspaceId.equals(workspace?.workspaceId, ignoreCase = true)
        if (parentId == node.workspaceId) {
            if (!mine) throw ApiError(500, "This folder isn’t in your drive.")
            return workspaceKey ?: throw ApiError(500, "Workspace not opened")
        }
        // A rotation here re-keyed the parent and hasn't reached this child: it is still wrapped under the previous key.
        rotatedKeys[node.workspaceId to parentId]?.let { kept ->
            if (kept.epoch != epoch && kept.previousEpoch == epoch) return kept.previousKey
        }
        // Someone else's key change reached the parent and not this child yet: the parent's key from before, as it was served.
        nodes.previousKey(node.workspaceId, parentId, epoch)?.let { return it }
        if (!mine && nodes.row(node.workspaceId, parentId)?.node?.let { epoch < it.keyEpoch } == true) throw OldKeyNotHeld()
        return nodes.key(node.workspaceId, parentId) ?: throw ApiError(500, "Open the containing folder first.")
    }

    @Synchronized
    /*
     * `replace` (a listing's own rows): a row of this drive or a share served differently from the one held, and not older,
     * is opened afresh and kept in its place once it opened; until then, and if it can't be opened, the held one stays.
     * `afresh`: opened again even if it is served as the one held, which goes if it doesn't open now. A family's always goes then,
     * with its key, which may be here without a row (`forget`): only what was here before, never what landed meanwhile.
     * Whichever it is, the held one answers until the new one takes its place: a screen that asks meanwhile would take none for gone.
     */
    fun open(served: NodeView, replace: Boolean = false, afresh: Boolean = false): Opened {
        var node = served
        val family = isFamilyWorkspace(node.workspaceId)
        val was = nodes.entry(node.workspaceId, node.id)
        fun goes() { was?.let { nodes.drop(node.id, it, keyToo = family) } }
        try { checkSuite(node.envelopeSuite) } catch (later: Exception) {
            if (afresh && was?.row?.node?.let(node::olderThan) != true) goes()
            throw later
        }
        // Before anything held is let go of for it; asked again where the ledger opens it.
        if (family) requireOpeningStands(node.workspaceId)
        was?.row?.let { held ->
            // A family folder has no change feed here: a row served differently (another member's rename, a new version, a
            // walk's re-key) is opened again through the ledger, never answered from what this process opened before. An
            // older answer arriving after a newer one (listings out of order) keeps the newer row and key.
            // A family folder's row is answered from the cache only when its area ledger opened it: one a share mount
            // left there goes, and the ledger is asked.
            val trusted = !family || was.ledger
            if (trusted && (!afresh && sameRecords(held.node, node) || node.olderThan(held.node))) return held
            if (!family && !replace && !afresh) return held
            // Its envelopes, where only the mirror has them: what is held stays when they can't be read back (RowUnread).
            node = node.whole()
            if (!trusted) goes()
        }
        node = node.whole()
        return try { openWhole(node, family) } catch (error: Throwable) { if (family || afresh) goes(); throw error }
    }

    /* The rest of `open`, for a row with its envelopes in it: opened, and kept in place of what is held of it. */
    private fun openWhole(node: NodeView, family: Boolean): Opened {
        // One id, one workspace on this phone where a family is involved: a family row whose id another workspace's row
        // holds (a personal file, a share), or a row of another workspace whose id a family row holds, is refused, so no
        // lookup or list keyed by node id can mix a family's item with another's (a server serving colliding ids).
        val others = nodes.workspacesOf(node.id).filterNot { it.equals(node.workspaceId, ignoreCase = true) }
        if (family && others.isNotEmpty()) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        if (!family && others.any { isFamilyWorkspace(it) }) throw Refused("Couldn’t open", "This item couldn’t be checked. Try again later.")
        // A family folder's node opens only through the area ledger, under keys its member list vouches for, never the personal path.
        // Its folder's invalidation as the ledger opened it: a forget meanwhile (a removal, a fork) keeps what opened out of the cache.
        var epoch = 0L
        val key = if (family) {
            familyNodes[node.id] = node.workspaceId
            openByLedger(node).let { (key, count) -> key.also { epoch = count } }.also { afterFamilyOpen?.invoke() }
        } else {
            val ctx = NodeKeyContext(node.workspaceId, node.id, node.parentId ?: node.workspaceId, node.parentKeyEpoch, node.keyEpoch)
            nodeOpen(ctx, parentKeyFor(node), base64urlDecode(node.keyEnvelope))
        }
        // Its key from before a key change under way, for what it holds that the change hasn't reached: failing to open it
        // is not failing to open the node. (A family folder's is the ledger's.)
        val before = if (family) null else node.previousKey?.takeIf { it.epoch != node.keyEpoch }?.let { old ->
            runCatching {
                old.epoch to nodeOpen(NodeKeyContext(node.workspaceId, node.id, node.parentId ?: node.workspaceId, old.parentEpoch, old.epoch),
                    parentKeyFor(node, old.parentEpoch), base64urlDecode(old.envelope))
            }.getOrNull()
        }
        val metadata = metadataOpen(MetadataContext(node.workspaceId, node.id, node.metadataVersion), key, base64urlDecode(node.metadataEnvelope))
        val result = oneCopy(openedRow(node, metadata, key, familyState.alike))
        if (family) {
            // Kept under the lock a forget clears the cache under, and only while the folder stands: a stale open keeps nothing.
            synchronized(familyCopiesLock) {
                requireFamilyEpoch(node.workspaceId, epoch)
                // Checked again where it is kept: nothing newer the ledger opened is ever replaced by an older row.
                val held = nodes.row(node.workspaceId, node.id)
                if (held != null && nodes.viaLedger(node.workspaceId, node.id) && node.olderThan(held.node)) return held
                nodes.put(result, key, viaLedger = true)
            }
        } else {
            beforeKept?.invoke(node.workspaceId)
            // Under the lock a family's proof takes: a folder proven a family's since this open began keeps nothing opened
            // under a share's or this account's keys (its rows open through the ledger alone).
            synchronized(familyCopiesLock) {
                if (isFamilyWorkspace(node.workspaceId)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
                // Asked again where it is kept, as a family's: an answer that comes late never replaces a row read since.
                nodes.row(node.workspaceId, node.id)?.let { held -> if (node.olderThan(held.node)) return held }
                nodes.put(result, key)
                nodes.keepPrevious(node.workspaceId, node.id, before)
            }
        }
        node.parentId?.let {
            parents[node.id] = it
            if (node.workspaceId == workspace?.workspaceId) catalogueParents[node.id] = it
        }
        return result
    }

    /*
     * The session has a vault for the app, one for Files and one for each transfer job, in one process: a row that another of
     * them (`others`) holds just as this one read or opened it is kept once, as the same object. Only an equal one, all of it,
     * and only in place of what this vault made itself: it took no less to get there. Its key, and what this vault knows of
     * where it came from, stay its own. An `Opened` and what is in it are never changed once made, but for its name's place
     * (`NameOrder`), the same for every vault.
     */
    internal fun oneCopy(row: Opened, others: List<Vault> = familyState.others(this)): Opened =
        others.firstNotNullOfOrNull { other -> other.nodes.row(row.node.workspaceId, row.id)?.takeIf { it == row } } ?: row

    /* The same for a row as the mirror has it, not opened yet. */
    internal fun oneCopy(node: NodeView, others: List<Vault>): NodeView =
        others.firstNotNullOfOrNull { other -> other.nodes.row(node.workspaceId, node.id)?.node?.takeIf { it == node } } ?: node

    /*
     * A family folder's row opened by the folder's ledger, which holds its key from then on, and the folder's invalidation count
     * as it did. Every way into the ledger is this one. Checked and opened in one step under the lock a forget takes: a write's
     * answer (an Undo, a file taken in, an upload's end, a repair) puts nothing into the ledger of a folder let go of since the
     * write began, though that ledger may hold the folder's keys still (route 25 no longer lists it). `afreshFor`: the item a repair
     * is for. What the ledger holds of it may be another key of the same epoch, and makes way for this row's: never another
     * item's, whatever the row names. In the same step: a late answer takes no key from a folder opened again since.
     */
    internal fun openByLedger(node: NodeView, afreshFor: NodeView? = null): Pair<ByteArray, Long> = synchronized(familyCopiesLock) {
        afreshFor?.let { checkWritten(node, it.workspaceId, it.id) }
        requireOpeningStands(node.workspaceId)
        whileLedgerOpens?.invoke()
        if (afreshFor != null && !areaLedger.holdsKeyOf(node.workspaceId, servedKey(node))) areaLedger.forgetNodeKey(node.workspaceId, node.id)
        areaLedger.openListedNode(node.workspaceId, servedKey(node)) to familyEpoch(node.workspaceId)
    }

    /* Within a write, its folder stands as it did when the write began, and the session does (`finalWriteGate`). A read has nothing it began with. */
    private fun requireOpeningStands(workspaceId: String) {
        requireFamilyEpoch(workspaceId, WriteIntent.epoch(workspaceId) ?: return)
        if (closed && !(locked && api.calls.outlasting)) throw SessionEnded()
    }

    /* A node whose key this device made or already held (a write), kept under its own workspace. */
    private fun adopt(node: NodeView, key: ByteArray, metadata: NodeMetadata): Opened {
        checkSuite(node.envelopeSuite)
        // Where the row was before this answer, read before it is replaced: afterwards the row already names the new folder.
        val previous = nodes.row(node.workspaceId, node.id)?.node?.parentId
        val said = metadata.asSealedIn(node, key)
        val result = openedRow(node, said, key, familyState.alike)
        // A write's answer into a folder proven a family's is kept only when the write decided at its entry to write as
        // the family's (its key the ledger's): then as the ledger's own row. One begun on another path is not kept: the
        // ledger opens it when listed.
        var newer: Opened? = null
        val kept = synchronized(familyCopiesLock) {
            // The answer is the row as the server has it now, which another device may have re-keyed since this write read its
            // key. That key is never filed as the new row's: the next write would seal under it and name it as the new one.
            // What is held stays, until a listing or the feed brings the row and its key.
            // Nor one that came late, over a row read since or for an item deleted for good since: the feed is past both, and
            // the item would stand in the folder it left until it changed again.
            if (!isFamilyWorkspace(node.workspaceId)) {
                val held = nodes.row(node.workspaceId, node.id)
                if (held != null && node.olderThan(held.node)) newer = held
                // Another than was handed over: read from this very record just now, so it opens.
                newer == null && !(held == null && node.id in cataloguePurged) && (said !== metadata || opensUnder(node, key)).also { if (it) nodes.put(result, key) }
            }
            else if (WriteIntent.decision(node.workspaceId) == true) run {
                // The family write's reply gate first (its own count, then the session), then the newer-row rule, then kept.
                requireWriteStands(node.workspaceId)
                // Never over a newer row the ledger opened (a listing that landed first, another member's rename since): an
                // older answer keeps it, as open() does.
                val held = nodes.row(node.workspaceId, node.id)
                if (held != null && nodes.viaLedger(node.workspaceId, node.id) && node.olderThan(held.node)) {
                    newer = held
                    return@run false
                }
                nodes.put(result, key, viaLedger = true)
                familyNodes[node.id] = node.workspaceId
                true
            } else false
        }
        newer?.let { return it }
        if (!kept) return result
        fileWritten(node, previous)
        // A share's top sits in its owner's folder, which this phone never opened: kept out of this index by id, as mountShares
        // keeps it, or one carrying the id of this account's own item would move that item's place.
        node.parentId?.let { parent ->
            if (node.workspaceId.equals(workspace?.workspaceId, ignoreCase = true) || nodes.key(node.workspaceId, parent) != null) rememberParent(node.id, parent)
        }
        return result
    }

    /* What a write answered with, kept only when it is the node written, in the workspace written to. */
    /*
     * A rename's, move's or restore's answer: the node's own columns, no current version joined (packages/db renameNode,
     * moveNode, restoreNode), though none of them changes the version. The version the row held is kept, so the file
     * opens straight after (before a listing or the feed brings the full row again).
     */
    private fun NodeView.keepingVersionOf(held: Opened): NodeView =
        if (currentVersion != null || kind != "file") this else copy(currentVersion = held.node.versionInFull())

    internal fun adoptWritten(node: NodeView, key: ByteArray, metadata: NodeMetadata, workspaceId: String, nodeId: String): Opened {
        checkWritten(node, workspaceId, nodeId)
        return adopt(node, key, metadata)
    }

    /*
     * A write's row filed in this vault's catalogue at once (out of the folder it left, into the one it is in), so a
     * listing asked for right after the write, as Files asks once told, has it before the feed brings it.
     */
    private fun fileWritten(node: NodeView, previous: String?) {
        if (node.workspaceId != workspace?.workspaceId) return
        val parent = node.parentId ?: return
        catalogueParents[node.id] = parent
        // Before the whole tree is built, only into a folder already listing from the device's copy.
        if (catalogueState != CatalogueState.READY && parent !in catalogueAnswers && (previous == null || previous !in catalogueAnswers)) return
        if (previous != null && previous != parent) catalogueChildren[previous]?.remove(node.id)
        catalogueChildren.getOrPut(parent) { ConcurrentHashMap.newKeySet() }.add(node.id)
    }

    /* Files and the pickers read these folders again (FilesRoots); every write that changes a folder's children ends here. */
    internal fun foldersChanged(folders: Collection<String?>) {
        toldFiles.incrementAndGet()
        FilesRoots.foldersChanged(context, folders.filterNotNull(), workspace?.root?.id)
    }
    /* Moves each time Files is told: a listing made meanwhile may not have been there to hear it. */
    internal val toldFiles = java.util.concurrent.atomic.AtomicInteger()

    fun forget(workspaceId: String, id: String) {
        nodes.forget(workspaceId, id)
    }

    /* `forget`, for a row the server said is gone (trashed from here, tombstoned, purged): Info closes on it. */
    fun remove(workspaceId: String, id: String) {
        nodes.remove(workspaceId, id)
    }

    /*
     * Every page of a folder, every key along the way opened; parents first, folders before files. Each row is opened by
     * itself: one that doesn't open (damaged, sealed by a changed client, a name the core refuses, a later format) is that
     * row's problem, said in `unread`, and the rows and pages after it go on. `fresh`: from the server, never the catalogue,
     * which may be behind it. `strict` (Compress, which must hold every file the folder holds now and nothing else): fresh,
     * and a row the page files under another folder or workspace throws ListingMismatch before anything of the page is
     * opened; a row that doesn't open as listed (or that only an older held row stands in for) throws ChildUnreadable
     * rather than being left out or answered by the older row. `onPage`: each page's rows as they open, before the next is
     * asked for (Compress counts them, and stops between pages). `served` (a move, whose source the server deletes): a row
     * counts as open only when it is the one just served, never an older or a newer one held here in its place.
     */
    fun list(folderId: String, workspaceId: String? = null, fresh: Boolean = false, strict: Boolean = false, served: Boolean = false, onPage: ((List<Opened>) -> Unit)? = null): Listed {
        // The catalogue answers first when it can, so a folder draws before the server is asked: only this account's own.
        if (!strict && !fresh && (workspaceId == null || workspaceId.equals(this.workspaceId, ignoreCase = true))) {
            catalogueChildren(folderId)?.let { return Listed(it, catalogueUnread(folderId), drive = this.workspaceId) }
        }
        // The workspace asked for (a family folder's), never one guessed by id alone.
        val ws = workspaceId ?: workspaceOf(folderId)
        val family = isFamilyWorkspace(ws)
        val epoch = familyEpoch(ws)
        var after: String? = null
        val children = ArrayList<Opened>()
        val unread = LinkedHashMap<String, NodeView>()
        val numbers = HashMap<String, Int?>()
        var folder: NodeView? = null
        val known = said.newest(ws)
        val shown = HashSet<String>()
        do {
            val page = api.children(folderId, ws, after)
            page.children.mapTo(shown) { it.id }
            // Rows are opened only in the workspace asked about; one claiming another is not this folder's.
            if (page.folder.workspaceId != ws || page.folder.id != folderId) throw ApiError(502, "HushOS answered with a different folder.")
            if (strict && page.children.any { !it.workspaceId.equals(ws, ignoreCase = true) || !it.parentId.equals(folderId, ignoreCase = true) }) {
                throw ListingMismatch()
            }
            val rows = ArrayList<Opened>()
            mend(page.ancestors + page.folder + page.children)
            openFolder(page, ws)
            for (child in page.children) {
                if (child.workspaceId != ws) continue
                // The listing's row is kept over a cached one that is older, or tied on every counter but different (a share's
                // row has no change order, and restoring an earlier version moves neither its key epoch nor its metadata
                // version), a move included. Nothing is evicted before the fresh row opened: one this phone can't open (a
                // parent key the page didn't carry) keeps the row held.
                val row = try {
                    open(child, replace = true)
                } catch (error: Exception) {
                    if (strict) throw ChildUnreadable()
                    wholeFolders(error, ws, folderId, family, epoch)
                    // A later format is said as that, never answered by the row from before it.
                    val held = if (error is NewerFormat) null else nodes.row(ws, child.id)
                    if (held != null && served) { unread[child.id] = child; continue }
                    if (held == null) {
                        if (child.trashedAt == null) unread[child.id] = child
                        nodes.putUnread(child)
                        // Where to look for it again, never over where an item by that id was seen before.
                        parents.putIfAbsent(child.id, folderId)
                        continue
                    }
                    held
                }
                if (served && !sameRecords(row.node, child)) { unread[child.id] = child; continue }
                // Only when the cache knows of a move this listing doesn't (its row is newer and under another folder) is
                // the row left out here: it belongs to its new folder.
                if (child.olderThan(row.node) && !row.node.parentId.equals(folderId, ignoreCase = true)) continue
                rows.add(row)
                if (served) numbers[child.id] = child.changeSeq
                // A newer row kept over this older one keeps its own parent too (a move this listing doesn't know of).
                if (!child.olderThan(row.node)) parents[child.id] = folderId
            }
            folder = page.folder
            children.addAll(rows)
            onPage?.invoke(rows)
            after = page.nextCursor
        } while (after != null)
        if (known != null) said.listed(ws, folderId, shown, known, com.hushos.app.data.drive.CopiesHere.of(context, ws, drive = ws.equals(ownWorkspaceId, ignoreCase = true)))
        saveIndex()
        return Listed(children.sortedWith(com.hushos.app.data.drive.NameOrder.rows), unread.values.toList(), folder, numbers, ws)
    }

    /* `list`'s rows that opened: for what acts on them or only needs the names there are. */
    fun listChildren(folderId: String, workspaceId: String? = null, strict: Boolean = false, onPage: ((List<Opened>) -> Unit)? = null): List<Opened> =
        list(folderId, workspaceId, strict = strict, onPage = onPage).rows

    /*
     * A page's folder and those above it, each refreshed from the page's own row where it differs (an owner's re-key
     * included), so the children open under the keys their new envelopes are wrapped in. Parents first. Above a share's root
     * the keys are the granter's: those stay closed, and a row the page can't open keeps the one held.
     */
    internal fun openFolder(page: com.hushos.app.data.drive.Listing, ws: String) {
        var pending = page.ancestors.filter { it.workspaceId == ws }
        repeat(pending.size) { pending = pending.filter { runCatching { open(it, replace = true) }.isFailure } }
        runCatching { open(page.folder, replace = true) }.onFailure {
            if (nodes.row(ws, page.folder.id) != null) return
            // This folder, or one above it, doesn't open here: said as that, not as whichever key it stopped at. A family
            // folder's is its ledger's to say, and a refusal's its own words.
            throw if (it is Refused || it is FamilyFailure || it is SessionEnded || isFamilyWorkspace(ws)) it else ItemUnreadable()
        }
    }

    /*
     * A folder and the folders above it opened as the server has them, and nothing in it: what a key change needs of where its
     * item is, which no row beside the item may stop. Not asked when this account's catalogue already holds it open.
     */
    internal fun openChain(folderId: String, ws: String) {
        if (ws.equals(workspaceId, ignoreCase = true) && catalogueState == CatalogueState.READY && nodes.row(ws, folderId) != null && nodes.key(ws, folderId) != null) return
        val page = api.children(folderId, ws, null)
        if (page.folder.workspaceId != ws || page.folder.id != folderId) throw ApiError(502, "HushOS answered with a different folder.")
        openFolder(page, ws)
    }

    /*
     * The same for a key change, which needs the folders' keys and not their names: the rows, whether or not each opened whole,
     * the outermost first, down to the first in a later format: what is below it takes no key from here. None where the
     * catalogue already holds the folder open.
     */
    internal fun openWalkChain(folderId: String, ws: String): List<NodeView> {
        if (ws.equals(workspaceId, ignoreCase = true) && catalogueState == CatalogueState.READY && nodes.row(ws, folderId) != null && nodes.key(ws, folderId) != null) return emptyList()
        val page = api.children(folderId, ws, null)
        if (page.folder.workspaceId != ws || page.folder.id != folderId) throw ApiError(502, "HushOS answered with a different folder.")
        try { openFolder(page, ws) } catch (_: ItemUnreadable) {}
        return (page.ancestors + page.folder).takeWhile { it.envelopeSuite == ENVELOPE_SUITE }
    }

    /*
     * Throws on what opening a row said of more than that row: the session over, its folder let go of or proven a family's
     * meanwhile, or the folder itself not open, when every row in it would fail alike. Returns when it is the row's own problem.
     */
    private fun wholeFolders(error: Exception, ws: String, folderId: String, family: Boolean, epoch: Long) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated || error is SessionEnded || error is Unreachable) throw error
        if (closed) throw SessionEnded()
        if (family) requireFamilyEpoch(ws, epoch)
        if (isFamilyWorkspace(ws) != family) throw error
        if (nodes.key(ws, folderId) == null) throw error
    }

    fun resolve(id: String): Opened {
        nodes.find(id)?.let { return it }
        if (id == rootId) listChildren(id) else parents[id]?.let { listChildren(it) }
            ?: run { standing(); throw ApiError(500, "Open this item again, then try again.") }
        nodes.find(id)?.let { return it }
        // There, where it was looked for, and not opening here: never taken for gone.
        if (nodes.unread(parents[id]?.let { workspaceOf(it) } ?: workspaceId, id) != null) throw ItemUnreadable()
        throw NotFound("This item no longer exists.")
    }

    /*
     * The item of this id in `drive`, no row of it held here (a key change drops them all): looked for in that drive where it was last
     * seen, by an id alone it would be asked of this account's own. A share's top comes with the share, which is opened again first.
     * Null only where the server doesn't list it there, or says itself that it is gone.
     */
    private fun foundAgain(id: String, drive: String): Opened? {
        if (drive.equals(workspaceId, ignoreCase = true)) resolve(id) else {
            if (!isFamilyWorkspace(drive)) openShareOf(id, drive)
            val seenIn = parents[id]
            when {
                nodes.row(drive, id) != null -> Unit
                seenIn != null -> list(seenIn, drive, fresh = true)
                !keptGone(drive, id, folder = false) -> throw ItemUnreadable()
            }
        }
        return nodes.row(drive, id) ?: if (nodes.unread(drive, id) != null) throw ItemUnreadable() else null
    }

    /*
     * What is pasted, moved or saved as a copy, and the folder of `drive` it goes into, each looked for in its own drive where no row of it
     * is held: by its id alone, neither a family's folder nor what somebody shared is found again after a key change.
     */
    fun findAgain(item: Opened, folder: String, drive: String) {
        if (nodes.row(drive, folder) == null) {
            if (!ownPlace(drive)) openShareOf(folder, drive)
            resolve(folder, drive)
        }
        val from = item.node.workspaceId
        nodes.row(from, item.id) ?: foundAgain(item.id, from) ?: throw NotFound("This item no longer exists.")
    }

    /* The shares opened again, for `id` of someone's `drive`. Throws the refusal of the one it is, or was last seen in, where none of those opens now. */
    private fun openShareOf(id: String, drive: String) {
        openOver(mountShares(), id, drive)
    }

    private fun openOver(mounts: List<ShareMount>, id: String, drive: String): Opened? {
        val over = mounts.filter { it.share.workspaceId.equals(drive, ignoreCase = true) && descends(id, it.share.node.id) }
        return over.firstNotNullOfOrNull { it.root } ?: over.firstOrNull()?.let { throw it.refusal() }
    }

    /*
     * The top of the share a folder of somebody else's drive is in, by which a job finds it again; null in this account's own drive.
     * `mounts`: the shares as the screen has them. Throws where none of them opens it: a job without it would look in this account's drive.
     */
    fun shareTop(folder: Opened, mounts: List<ShareMount>?): String? = if (folder.node.workspaceId.equals(workspaceId, ignoreCase = true)) null else
        openOver(mounts ?: mountShares(), folder.id, folder.node.workspaceId)?.id ?: throw NotFound("This item no longer exists.")

    /*
     * The folder of this id in `drive`, whatever else here has it: the row held, else as the server gives the folder itself (the
     * one an item was last seen in says no drive).
     */
    fun resolve(folderId: String, drive: String): Opened {
        nodes.row(drive, folderId)?.let { return it }
        list(folderId, drive, fresh = true)
        return nodes.row(drive, folderId) ?: throw NotFound("This folder no longer exists.")
    }

    fun openVersion(item: Opened, version: VersionListView? = null): OpenedVersion {
        // A family's file decrypts only under the key its area ledger opened, never one a share mount left in this
        // vault's cache (another vault may have proved the folder a family's since): refused first, as iOS's does.
        val ws = item.node.workspaceId.lowercase()
        if ((isFamilyWorkspace(ws) || familyEpochs.containsKey(ws)) && !nodes.viaLedger(ws, item.id)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        val key = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        // Whatever reads it: a row from before a save here names what the save replaced.
        if (version == null && SavedHere.behind(item.node)) throw ReplacedSince()
        val current = if (version != null) item.node.currentVersion else inFull(item, content = true).node.currentVersion
        val id = version?.id ?: current?.id ?: throw NotFound("This file has no content yet.")
        val objectId = version?.objectId ?: current!!.objectId
        val envelope = version?.contentKeyEnvelope ?: current!!.contentKeyEnvelope
        val suite = version?.contentSuite ?: current!!.contentSuite
        val nonce = version?.contentNonce ?: current!!.contentNonce
        val rowSize = (version?.plaintextSize ?: current?.plaintextSize)?.toULongOrNull()
        // One under a past key opens with that, which the file's present key holds.
        val opened = version?.takeIf { it.pastKey != null }?.content(item.node, key)
            ?: versionOpen(VersionContext(item.node.workspaceId, item.id, id, objectId), suite, key, base64urlDecode(envelope), rowSize)
        val content = Content(item.node.workspaceId, objectId, suite, opened.key, base64urlDecode(nonce), opened.plaintextSize, opened.thumbnailBytes)
        return OpenedVersion(content, id)
    }

    /*
     * The address of the version of `item` this phone listed, for a file that goes to another app, with what the server says of the file as
     * it gives it: whether it still is that version, in that folder. Null where it is another by now, which is looked at anew; thrown where
     * it is in the Trash.
     */
    internal fun asServed(item: Opened): String? {
        val version = item.node.currentVersion?.id ?: return null
        val served = api.versionServed(version, item.node.workspaceId)
        val now = served.node
        if (now.trashedAt != null) throw java.io.FileNotFoundException("This item no longer exists.")
        val same = now.id.equals(item.id, ignoreCase = true) && now.currentVersion?.id.equals(version, ignoreCase = true) && now.parentId.equals(item.node.parentId, ignoreCase = true)
        return if (same) served.url else null
    }

    /*
     * Downloads and decrypts a file's version into `destination`, chunk by chunk, resuming a `.part` an earlier try left.
     * Every chunk is fetched, the padding of a suite 3 object included, so the store never learns where the file ends;
     * the core returns only the file's own bytes. `sealed`: the object as the server has it instead, thumbnail and all, each
     * piece opened before it is written, left at the `.part` this names for the kept store to look at. `forApp`: the file as it was
     * listed for another app that opens it, which every address of it is held against (`asServed`). `within`: what else everything is
     * written under, inside every other lock (ReadableCopy.write).
     */
    fun download(id: String, destination: File, version: VersionListView? = null, expectedVersionId: String? = null, workspaceId: String? = null,
                 familyEpochAt: Long? = null, sweptToo: Boolean = true, sealed: ((Content) -> File)? = null, forApp: Opened? = null,
                 within: (() -> Unit) -> Unit = { it() }, progress: (Float) -> Unit = {}): OpenedVersion {
        // A family file's folder may be let go of while this runs (a removal): what it was before anything is opened. Its
        // read copies may be swept meanwhile too (a cache clean): nothing is written after that either.
        val began = HashMap(familyEpochs)
        val beganCopies = HashMap(familyCopyEpochs)
        // The row of the workspace asked for, never another with the same id (resolve alone prefers this account's own).
        val item = if (workspaceId == null) resolve(id)
            else nodes.row(workspaceId, id) ?: foundAgain(id, workspaceId) ?: throw NotFound("This item no longer exists.")
        val ws = item.node.workspaceId.lowercase()
        val family = isFamilyWorkspace(ws) || familyEpochs.containsKey(ws)
        // A family's file downloads only under the key its area ledger opened, never one a share mount left in the cache.
        if (family && !nodes.viaLedger(ws, item.id)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        // A caller that checked the folder's access first read its count before that check (`familyEpochAt`).
        val epoch = familyEpochAt ?: began[ws]?.first ?: 0L
        try {
            val v = openVersion(item, version)
            // The copy's path is keyed by the version the caller saw: another version never goes there.
            if (expectedVersionId != null && v.versionId != expectedVersionId) throw ReplacedSince()
            fun address() = if (forApp == null) api.versionUrl(v.versionId, item.node.workspaceId) else asServed(forApp) ?: throw ReplacedSince()
            var url = address()
            // Its folder made, each chunk written and the file kept only while this vault's session lasts and, for a family
            // file, while its folder stands, under the lock a forget and a session's end take: either they come after a
            // write (and the forget or the account's wipe deletes it), or nothing more is written.
            val chunk = v.layout.chunkBytes.toLong()
            val part = sealed?.invoke(v.content)
            Resumable.download(part?.let { File(it.path.removeSuffix(KeptStore.PART)) } ?: destination, v.layout.chunkCount, if (part == null) chunk else chunk + v.layout.tagBytes.toLong(),
                finish = part == null, held = { if (part == null) (it.length() / chunk).toULong() else KeptStore.pieces(it, v.content) },
                online = { Resumable.online(context) }, progress = progress, fileSize = v.content.plaintextSize.toLong(),
                onExpired = { url = address() },
                lock = familyCopiesLock,
                // And only while the account it opened for is still here (the wipe's lock, after the copies lock as
                // everywhere): an account's wipe before this vault closes (deletion, the device removed) stops it too.
                guard = { step -> Reservations.whileAccount(ledgerGeneration) { var done: Any = Unit; within { done = step() }; done } ?: throw SessionEnded() },
                check = {
                    if (closed) throw SessionEnded()
                    if (family) {
                        requireFamilyEpoch(ws, epoch)
                        // Its read copies swept meanwhile (a cache clean): nothing more is written where they were. A kept copy is
                        // none of them (`sweptToo`).
                        if (sweptToo && (familyCopyEpochs[ws] ?: 0L) != (beganCopies[ws] ?: 0L)) throw FamilyFailure(FamilyWords.OPEN_AGAIN)
                    }
                    // Proven a family's folder since this began (a share's): nothing more is written under the share's key.
                    else if (isFamilyWorkspace(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
                },
            ) { index ->
                val bytes = api.range(url, chunkRange(v.content.suite, v.content.plaintextSize, v.content.thumbnailBytes, index))
                val plain = chunkDecrypt(v.content, index, bytes)
                if (part == null) plain else { plain.fill(0); bytes }
            }
            return v
        } catch (error: Throwable) {
            // Let go of meanwhile: the family's words say why. Nothing is deleted here: what this download wrote went with
            // the forget (or the account's wipe), and whatever is at its paths now is a newer download's.
            if (family && !closed && familyEpoch(ws) != epoch) requireFamilyEpoch(ws, epoch)
            throw error
        }
    }

    /*
     * The contents of a file at the version the caller saw, handed over piece by piece to be looked at. Unlike a download's,
     * nothing of them is written anywhere, so nothing can be left on the phone. For no longer than a download would go on: until
     * this vault's session ends or, for a family's file, its folder is let go of. `before` each piece is fetched, and fetched
     * again: throws to stop.
     */
    internal fun readThrough(item: Opened, versionId: String, before: () -> Unit = {}, take: (ByteArray) -> Unit) {
        val ws = item.node.workspaceId.lowercase()
        val family = isFamilyWorkspace(ws) || familyEpochs.containsKey(ws)
        val epoch = familyEpochs[ws]?.first ?: 0L
        val v = openVersion(item)
        if (!v.versionId.equals(versionId, ignoreCase = true)) throw ReplacedSince()
        var url = api.versionUrl(v.versionId, item.node.workspaceId)
        for (index in 0uL until v.layout.chunkCount) {
            val piece = Resumable.run(online = { Resumable.online(context) }, onExpired = { url = api.versionUrl(v.versionId, item.node.workspaceId) }) {
                before()
                val range = chunkRange(v.content.suite, v.content.plaintextSize, v.content.thumbnailBytes, index)
                val sealed = api.range(url, range)
                // An answer that was cut short doesn't open either, and would pass for a file whose bytes are broken.
                if (sealed.size.toULong() != range.end - range.start + 1uL) throw Unreachable()
                chunkDecrypt(v.content, index, sealed)
            }
            // Under the locks `download` writes under, and for its reasons: a forget, a session's end or an account's wipe comes
            // after this piece, or nothing more is handed over.
            synchronized(familyCopiesLock) {
                if (closed) throw SessionEnded()
                // Not under a key its family let go of, nor under a share's once the folder is proven a family's.
                if (family) requireFamilyEpoch(ws, epoch) else if (isFamilyWorkspace(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
                Reservations.whileAccount(ledgerGeneration) { take(piece) } ?: throw SessionEnded()
            }
        }
    }

    /*
     * This vault's session ended (a sign-out, the account deleted, a lost session, another sign-in): no download of it
     * writes again, and every family folder it knew is let go of.
     */
    fun close() {
        eachStep(listOf({
            synchronized(familyCopiesLock) {
                eachStep(listOf(
                    // The session's end for every vault of it (the Files app's, a job's): the next vault of the session starts afresh.
                    { familyState.close() },
                    {
                        for (ws in familyAreas.keys + familyNodes.values.map { it.lowercase() } + familyEpochs.keys)
                            familyEpochs.compute(ws) { _, old -> ((old?.first ?: 0L) + 1) to FamilyWords.OPEN_AGAIN }
                    },
                ))
            }
        }, { familyState.revoked() }))
    }

    /*
     * The session is over (FamilySessionState.close), and everything here refuses already: no key and no name stays in this
     * vault, whoever still holds it, and its requests end. What a call under way opened itself it finishes with, and files nowhere.
     */
    internal fun letGo() {
        eachStep(allHeld.map { { it.drop() } } + listOf(
            { latestSettings.set(null) }, { sentAsked.clear() }, { sentProven.clear() }, { nodes.shut() }, { rotatedKeys.clear() },
            { ownIdentities.shut() }, { unusedNumbers.clear() }, { areaLedger.clear() }, { areaIndexes.clear() }, { catalogueDevice = null; catalogueRecent = null },
            { closePhotos() }, { memory.letGo() }, { api.calls.end(locked) },
        ))
    }

    fun thumbnail(id: String, workspaceId: String? = null): ByteArray? {
        // The workspace's own row of the id, never another's (resolve alone prefers this account's own).
        return thumbnail(if (workspaceId == null) resolve(id) else nodes.row(workspaceId, id) ?: return null)
    }

    /* Of the very version `item` has, whatever its row says by now. */
    fun thumbnail(item: Opened): ByteArray? {
        // The folder's invalidation count before anything is asked: a picture a removal overtook is not kept.
        val epoch = familyEpoch(item.node.workspaceId)
        // The own drive's the same way: one a refusal overtook is neither kept nor shown.
        val refusals = mirror.refusals.takeIf { !isFamilyWorkspace(item.node.workspaceId) }
        fun stands() { if (refusals != null) mirror.refusalSince(refusals)?.let { throw it } }
        if (isFamilyWorkspace(item.node.workspaceId) && !nodes.viaLedger(item.node.workspaceId, item.id)) return null
        if (!item.hasThumbnail) return null
        val v = openVersion(item)
        if (v.content.thumbnailBytes == 0u) return null
        thumbnails.sealed(v.versionId)?.let { kept ->
            runCatching { thumbnailDecrypt(v.content, kept) }.onSuccess { return it }
            // Its bytes on the phone are damaged: fetched again.
            thumbnails.forget(v.versionId)
        }
        val url = thumbnailAddresses.of(v.versionId, item.node.workspaceId) ?: return null
        // The range is a fixed tail window (so the store never learns the trailer's length); keep only the trailer at its end.
        val window = api.range(url, thumbnailRange(v.content.suite, v.content.plaintextSize, v.content.thumbnailBytes))
        val trailer = window.copyOfRange(maxOf(0, window.size - v.content.thumbnailBytes.toInt() - 16), window.size)
        val picture = thumbnailDecrypt(v.content, trailer)
        synchronized(familyCopiesLock) {
            requireFamilyEpoch(item.node.workspaceId, epoch)
            thumbnails.keep(v.versionId, item.node.workspaceId, trailer, ::stands)
        }
        // Not kept (the disk refused it), or refused just after.
        stands()
        return picture
    }

    /* A row's small picture if it is kept on this phone; null where it, or the row's own envelope, would have to be fetched. */
    fun keptThumbnail(item: Opened): ByteArray? {
        if (isFamilyWorkspace(item.node.workspaceId) && !nodes.viaLedger(item.node.workspaceId, item.id)) return null
        val kept = item.node.currentVersion?.id?.takeIf { item.hasThumbnail }?.let(thumbnails::sealed) ?: return null
        val whole = item.copy(node = item.wholeOrNull() ?: return null)
        return runCatching { thumbnailDecrypt(openVersion(whole).content, kept) }.getOrNull()
    }

    fun trash(): List<TrashItem> = ownTrash().rows

    /* This account's own Trash, with what in it doesn't open here said to be missing (`unread`), as a family's is. */
    fun ownTrash(): TrashList {
        // Only once this vault read the feed to its end and filed what it brought, and only if nothing more came while the list
        // was made: Empty Trash deletes everything the server holds, what was trashed on another device since among it.
        catalogueFiled?.let { at ->
            val list = catalogueTrash()?.let { TrashList(it, unread = catalogueUnreadTrash()) }
            if (list != null && catalogueFiled === at) return list
        }
        val ws = workspaceId
        var after: String? = null
        val result = ArrayList<TrashItem>()
        val unread = ArrayList<UnreadTrash>()
        do {
            val page = askingDrive(ws) { api.trashListing(ws, after) }
            for (entry in page.items) {
                // Another workspace's row is none of this Trash's, whatever the server lists: deleting it from here would
                // delete it there (a family's file, for everyone in it).
                if ((entry.ancestors + entry.node).any { !it.workspaceId.equals(ws, ignoreCase = true) }) continue
                entry.ancestors.forEach { runCatching { open(it) } }
                // A newer row held here says it was put back: not in the Trash any more.
                runCatching { open(entry.node, afresh = true) }
                    .onSuccess { if (it.node.trashedAt != null) result.add(TrashItem(it, entry.parentTrashed, folderName(entry.node.parentId), foldersAbove(it))) }
                    .onFailure { unread.add(UnreadTrash(entry.node.id, entry.ancestors.map { above -> above.id }.toSet())) }
            }
            after = page.nextCursor
        } while (after != null)
        return TrashList(result, unread = unread)
    }

    /* The folders above an item in its own workspace, nearest first, as far as this device holds them. */
    internal fun foldersAbove(item: Opened): List<Opened> {
        val chain = ArrayList<Opened>()
        var cursor = item.node.parentId
        while (cursor != null && chain.size < 256) {
            val folder = nodes.row(item.node.workspaceId, cursor) ?: break
            chain.add(folder)
            cursor = folder.node.parentId
        }
        return chain
    }

    /*
     * A family folder's Trash, every page of it asked afresh and opened by its ledger, each row with the folders above it as
     * the server lists them. A row that doesn't open here is said to be missing (`unread`), never left out in silence. A
     * family let go of while a page is out throws the family's words, and the page opens nothing.
     */
    fun familyTrash(workspaceId: String): TrashList {
        if (!isFamilyWorkspace(workspaceId)) throw com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
        val epoch = familyEpoch(workspaceId)
        val rows = ArrayList<TrashItem>()
        val unread = ArrayList<UnreadTrash>()
        var after: String? = null
        do {
            val page = api.trashListing(workspaceId, after)
            requireFamilyEpoch(workspaceId, epoch)
            for (entry in page.items) try {
                // The whole path is this folder's, or none of it is opened: another workspace's folder is no parent here, and
                // deleting it would take nothing of this one's with it.
                if ((entry.ancestors + entry.node).any { !it.workspaceId.equals(workspaceId, ignoreCase = true) }) throw com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.FamilyWords.COULDNT_CHECK_KEYS)
                // Top first, as they are listed: each opens under the one before.
                val above = entry.ancestors.map { open(it, replace = true) }.asReversed()
                val item = open(entry.node, replace = true)
                // A newer row held here says it came back or went elsewhere: not in the Trash any more.
                if (item.node.trashedAt != null) rows.add(TrashItem(item, entry.parentTrashed, above.firstOrNull()?.name, above, entry.mayDelete))
            } catch (error: Exception) {
                requireFamilyEpoch(workspaceId, epoch)
                unread.add(UnreadTrash(entry.node.id, entry.ancestors.filter { it.workspaceId.equals(workspaceId, ignoreCase = true) }.map { it.id }.toSet()))
            }
            after = page.nextCursor
        } while (after != null)
        return TrashList(rows, unread = unread)
    }

    /* What changed lately (`Recents`); from the tail of the change feed until the catalogue can answer. */
    /* `families`: the family folders indexed here (AreaIndex.kt) too, as Home's Recent shows them; the Files app's stays personal. */
    fun recents(limit: Int = 60, families: Boolean = false, keep: (Opened) -> Boolean = { true }): Recents {
        catalogueRecents(limit, keep, families)?.let { return it }
        val view = loadWorkspace()
        val since = mirror.refusals
        val feed = askingDrive(view.workspaceId) { api.changes(view.workspaceId, maxOf(0, view.changeSeq - 400), 400) }
        val latest = LinkedHashMap<String, NodeView>()
        for (change in feed.changes) {
            if (change.kind != "node") continue
            val node = change.node ?: continue
            if (node.parentId == null || node.trashedAt != null || (!node.isFolder && node.currentVersion == null)) { latest.remove(node.id); continue }
            latest[node.id] = node
        }
        // The index is one file, written whole: once for them all, not once a row.
        rememberParents(latest.values.mapNotNull { node -> node.parentId?.takeIf { parents[node.id] != it }?.let { node.id to it } }.toMap())
        /*
         * What each folder holds, listed in this read: once, however many of its rows changed. A row held from before never
         * stands in for it: the feed says nothing of what is in a folder put in the Trash, and its listing is refused.
         */
        val there = HashMap<String, Map<String, Opened>>()
        val items = ArrayList<Opened>()
        for (node in latest.values) {
            // Its folder by the change itself, or by a row held here that is newer; never by the index, which a listing that was
            // late may have set back meanwhile.
            val folder = nodes.row(node.workspaceId, node.id)?.node?.takeIf { node.olderThan(it) }?.parentId ?: node.parentId ?: continue
            val rows = there[folder] ?: try {
                list(folder, view.workspaceId, fresh = true).rows.associateBy { it.id }
            } catch (_: Unreachable) {
                // No answer: its next row asks again.
                continue
            } catch (_: Exception) {
                emptyMap()
            }.also { there[folder] = it }
            // A row held from before that the listing couldn't replace is not what changed.
            val row = rows[node.id]?.takeIf { !it.node.olderThan(node) } ?: continue
            if (row.node.trashedAt != null || (!row.isFolder && row.node.currentVersion == null)) continue
            if (row.node.changeSeq == node.changeSeq && row.node.currentVersion?.id != node.currentVersion?.id) continue
            items.add(row)
        }
        // The drive refused while its folders were listed, by another request: that is the answer, not a Recent with nothing in it.
        mirror.refusalSince(since)?.let { throw it }
        return Recents(items, limit, keep) { nodes.find(it)?.node?.parentId ?: parents[it] }
    }

    /* The versions of exactly this file, in its own workspace: a share's top can carry the id of one of this account's files. */
    /* The versions this account is told of, for a screen to show (`versionsNow` for what is decided by one not being there). */
    fun versions(item: Opened): List<VersionListView> = api.history(item.id, item.node.workspaceId).versions

    // Writes

    /*
     * `copy`: set when the name comes from a record that existed before (a copy, a save from a link); see Prior.
     * `attributes`: a copied folder's source's, carried whole (keys this app doesn't know included); none for a new one.
     */
    /* `result`: a folder a tool makes for its results (SaveRuns.kt), signed by their sources, into a family folder too. */
    /* `onMinted` hears the new folder's id before its creation is sent (a save run records it first); a throw sends nothing. */
    /* `copyWithin`: a copied folder within its own family folder (copyInside), made through the family's ledger. */
    /* `drive`: the one `parentId` is in, where the caller knows it: never another's folder of the same id. */
    fun createFolder(parentId: String, name: String, copy: Prior? = null, attributes: Map<String, String> = emptyMap(), moving: Boolean = false,
                     result: Boolean = false, onMinted: (String) -> Unit = {}, copyWithin: Boolean = false, drive: String? = null, last: () -> Unit = {}): Opened =
        createFolder(name, copy, attributes, moving || copyWithin, result, onMinted, last) { if (drive != null) resolve(parentId, drive) else resolve(parentId) }

    /*
     * Into the very row `held` names, workspace and all, as this process holds it now (a save run's destination, checked by
     * its workspace): never looked up again by id, which answers with the own Drive's row first and so could name another
     * workspace's folder. One no longer held is refused before anything is minted or sent.
     */
    fun createFolder(held: Opened, name: String, copy: Prior?, onMinted: (String) -> Unit): Opened =
        createFolder(name, copy, emptyMap(), moving = false, result = true, onMinted = onMinted) {
            nodes.row(held.node.workspaceId, held.id) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        }

    /* `last`: asked with the request ready, right before it goes; what it throws ends it unsent. */
    private fun createFolder(name: String, copy: Prior?, attributes: Map<String, String>, moving: Boolean, result: Boolean, onMinted: (String) -> Unit,
                             last: () -> Unit = {}, findParent: () -> Opened): Opened = writing {
        // Shared folders belong to the granter's workspace; an editor writes there, and the id is minted there.
        val parent = findParent()
        val ws = parent.node.workspaceId
        // A family folder takes a new folder through its ledger, a moved folder's copy (moveAcross) and a copy within the folder
        // (`moving` carries copyInside's too); a copy into one from anywhere else isn't offered.
        val family = if (copy != null && !moving && !result) { refuseFamilyWrite(ws); false } else familyTarget(ws)
        if (!family) nodes.key(parent) ?: throw ApiError(500, "Open the containing folder first.")
        val epoch = newEpoch(ws, family)
        val made = IdField.NODE.mint(ws)
        val id = made.id
        val (key, wrapped) = newNodeKey(id, parent, epoch, family)
        try {
            val metadata = NodeMetadata(typedName(name), null, null, null, attributes)
            val sealed = metadataSeal(MetadataContext(ws, id, 1uL), key, metadata)
            val signature = if (copy != null) signCopiedMetadata(ws, id, NodeKind.FOLDER, sealed, copy) else signMetadata(ws, id, NodeKind.FOLDER, 1uL, sealed)
            onMinted(id)
            val request = JSONObject().putId(made).put("parentId", parent.id).put("keyEpoch", epoch.toLong())
                .put("parentKeyEpoch", parent.node.keyEpoch.toLong()).put("keyEnvelope", base64urlEncode(wrapped)).put("metadataEnvelope", base64urlEncode(sealed))
                .put("metadataSignature", signature)
            sendingIntoFamily(ws)
            last()
            val served = api.createFolder(ws, request)
            // A reply naming another folder is no answer (checkWritten throws). The row filed is the folder as it was sent (its
            // place, key epochs, envelopes and signature); the reply gives only what the server assigns (its change number,
            // times, the signer it recorded), as the web's createFolderPath does.
            checkWritten(served, ws, id)
            val node = createdAsSent(served, parent, epoch, base64urlEncode(wrapped), base64urlEncode(sealed), signature)
            adoptWritten(node, key, metadata, ws, id).also { foldersChanged(listOf(parent.id)) }
        } catch (error: Exception) {
            // The server didn't take it: the key the ledger made for it goes (the web's forgetNodeKey).
            if (family) areaLedger.forgetNodeKey(ws, id)
            throw error
        }
    }

    /* A folder this device created, as it sent it: only the server's own fields come from its reply. */
    private fun createdAsSent(served: NodeView, parent: Opened, epoch: ULong, keyEnvelope: String, metadataEnvelope: String, signature: String): NodeView {
        val raw = (runCatching { JSONObject(served.rawJson) }.getOrNull() ?: JSONObject().put("id", served.id).put("workspaceId", served.workspaceId))
            .put("parentId", parent.id).put("kind", "folder").put("keyEpoch", epoch.toLong()).put("parentKeyEpoch", parent.node.keyEpoch.toLong())
            .put("keyEnvelope", keyEnvelope).put("metadataVersion", 1).put("metadataEnvelope", metadataEnvelope).put("metadataSignature", signature)
            .put("currentVersion", JSONObject.NULL).put("trashedAt", JSONObject.NULL).put("envelopeSuite", ENVELOPE_SUITE)
            .put("prevKeyEnvelope", JSONObject.NULL).put("prevKeyEpoch", JSONObject.NULL).put("prevParentKeyEpoch", JSONObject.NULL)
        return served.copy(parentId = parent.id, kind = "folder", keyEpoch = epoch, parentKeyEpoch = parent.node.keyEpoch,
            metadataVersion = 1uL, currentVersion = null, trashedAt = null, envelopeSuite = ENVELOPE_SUITE,
            sealed = Sealed(SealedParts(raw.toString(), keyEnvelope, metadataEnvelope, signature, served.previousKey)))
    }

    fun rename(id: String, name: String): Opened = writing {
        val clean = typedName(name)
        reseal(resolve(id)) { it.copy(name = clean) }
    }

    /*
     * Exactly the row in `workspaceId` (a share's top, a family's item): never the own drive's row that carries the same id,
     * which an id-only lookup prefers. One not held is listed by id only if that finds this very row; otherwise refused.
     */
    fun exactRow(workspaceId: String, id: String): Opened =
        item(workspaceId, id) ?: resolve(id).takeIf { it.node.workspaceId.equals(workspaceId, ignoreCase = true) }
            ?: throw NotFound("Open this item again, then try again.")

    fun rename(workspaceId: String, id: String, name: String): Opened = writing {
        val clean = typedName(name)
        reseal(exactRow(workspaceId, id)) { it.copy(name = clean) }
    }

    /*
     * Sets a folder's colour (the `colour` attribute, see the core's colour.rs), or with null takes it back to the plain
     * folder colour: sealed again as a rename seals it, the name and every other attribute carried over.
     */
    fun recolour(id: String, colour: String?): Opened = writing { recoloured(resolve(id), colour) }

    /* As `rename(workspaceId, id, name)`: exactly that row, never the own drive's of the same id. */
    fun recolour(workspaceId: String, id: String, colour: String?): Opened = writing { recoloured(exactRow(workspaceId, id), colour) }

    private fun recoloured(item: Opened, colour: String?): Opened {
        if (!item.isFolder) throw ApiError(400, "Only a folder has a colour.")
        val attributes = try {
            withFolderColour(item.metadata.attributes, colour)
        } catch (refused: com.hushos.core.CoreException) {
            throw ApiError(400, refused.message.orEmpty())
        }
        return reseal(item) { it.copy(attributes = attributes) }
    }

    internal val owedPhotos by lazy { OwedPhotos(this) }

    /*
     * Whether this account's word on a file's photo goes into its record, as the server takes one that comes with a new version
     * (nameToPublish in packages/db/src/drive.ts) and as the web asks: it owns the drive, manages the family, or sealed the name
     * there now. Decided by who saves and who sealed the name, so it says nothing of what the file is. Null while the family's
     * member list isn't known here. Which drive is one's own always is: a save and what is owed run inside a write, which has asked
     * the server for it first.
     */
    private fun saysPhoto(node: NodeView): Boolean? {
        if (node.metadataSigner?.id.equals(api.session.userId, ignoreCase = true)) return true
        val group = familyOf(node.workspaceId) ?: return node.workspaceId.equals(ownWorkspaceId, ignoreCase = true)
        return acceptedChainOf(group)?.roster()?.members?.any {
            it.userId.equals(api.session.userId, ignoreCase = true) && it.status == MemberStatus.ACTIVE && GroupRole.MEMBERS in it.roles
        }
    }

    /* Each received share's root and role as last listed (`mountShares`); two on one item: the viewer's first, which the server has count. */
    private var shareRoles: List<Pair<Opened, String>> by Held(emptyList())

    /* Whether the item is itself one of them: its folder's row here, if any, may be from a share that ended. */
    internal fun sharedItself(workspaceId: String, id: String): Boolean =
        shareRoles.any { (root) -> root.id.equals(id, ignoreCase = true) && root.node.workspaceId.equals(workspaceId, ignoreCase = true) }

    /* Whether the share nearest `item` lets this person only look. */
    private fun looksOnly(item: Opened) = EditRights.nearestMount(item, shareRoles, { it.first }, { at -> at.node.parentId?.let { item(at.node.workspaceId, it) } })?.second == "viewer"

    /*
     * The records owed, sealed now: after each sync, of the files this vault holds (a family's only while it is open here). One
     * that is settled, or isn't this person's to write any more, is forgotten. The rest wait, for as long as `OwedPhoto` says.
     */
    fun payOwedPhotos() {
        for (owed in owedPhotos.all()) {
            val limit = if (item(owed.workspaceId, owed.nodeId) == null) OwedPhoto.GIVEN_UP_MS else try {
                writing {
                    val item = exactRow(owed.workspaceId, owed.nodeId)
                    when {
                        item.node.currentVersion?.id != owed.versionId -> OwedPhoto.LANDS_WITHIN_MS
                        saysPhoto(item.node) == false || looksOnly(item) -> 0L
                        saysPhoto(item.node) == null -> OwedPhoto.GIVEN_UP_MS
                        else -> {
                            if (item.metadata.attributes.photoMark != PhotoMark.of(owed.value)) reseal(item) { it.copy(attributes = it.attributes.withPhoto(owed.value)) }
                            0L
                        }
                    }
                }
            } catch (error: Exception) {
                error.rethrowIfCancelled()
                OwedPhoto.GIVEN_UP_MS
            }
            if (owedPhotos.clock() - owed.at >= limit) owedPhotos.drop(owed)
        }
    }

    /* A node's record sealed again in place with `change` applied: the path a rename and a colour share. */
    private fun reseal(item: Opened, change: (NodeMetadata) -> NodeMetadata): Opened = try { sealRecord(item, change) } catch (stale: ApiError) {
        if (stale.status != 409 || stale.code != "stale") throw stale
        // Moved or saved to since it was listed, its name the one this was made from: sent again over it as it is now.
        val now = readAgain(item)?.takeIf { it.node.metadataVersion == item.node.metadataVersion && it.node.changeSeq != item.node.changeSeq } ?: throw stale
        sealRecord(now, change)
    }

    /*
     * An item as the server has it now, wherever it went, after a `stale`: from the change feed of its drive, this account's own
     * or a family's; in a share, the shares, which bring its top's key, then the folder of what is below one, where that is here.
     * Null when it isn't here any more.
     */
    internal fun readAgain(item: Opened): Opened? {
        val ws = item.node.workspaceId
        val group = familyOf(ws)
        if (group != null) {
            catchUpFamily(group)
            areaNow(ws, group)
        } else if (ws.equals(workspaceId, ignoreCase = true)) pullForWrite()
        else {
            mountShares()
            item.node.parentId?.takeIf { !sharedItself(ws, item.id) && nodes.row(ws, it) != null }?.let { list(it, ws, fresh = true) }
        }
        return nodes.row(ws, item.id)
    }

    /*
     * The change number a write may name for `node`, whose record `key` is for: only when this very row's envelope opens to
     * that key. The one held answers for its whole epoch, and a key swapped in by someone's move has the epoch of the one it
     * replaced, so a row read since can have another. Null then, and what is replaced is kept for a look. Null in someone's
     * share: only a drive's own people are told what changed there, and the server refuses a number from anyone else.
     */
    internal fun seen(node: NodeView, key: ByteArray): Int? {
        val seq = node.changeSeq?.takeIf { it > 0 } ?: return null
        if (!isFamilyWorkspace(node.workspaceId) && !node.workspaceId.equals(workspaceId, ignoreCase = true)) return null
        return seq.takeIf { rowKey(node)?.contentEquals(key) == true }
    }

    /*
     * `item` with its envelopes in it, for what is made or opened from it: read back from the mirror, or where that can't be
     * done, as the server has it now (`readAgain`). By then it may be another row: refused as the server refuses a write then,
     * and for its content alone (`content`) only when that is another version's. Never refused as gone.
     */
    internal fun inFull(item: Opened, content: Boolean = false): Opened {
        if (item.node.atHand) return item
        item.node.wholeOrNull()?.let { return item.copy(node = it) }
        val now = readAgain(item)?.let { again -> (again.node.wholeOrNull() ?: servedAgain(again))?.let { again.copy(node = it) } } ?: throw RowUnread()
        fun NodeView.stands() = if (content) listOf(keyEpoch, currentVersion?.id) else listOf(keyEpoch, currentVersion?.id, metadataVersion, parentId)
        if (now.node.stands() == item.node.stands()) return now
        throw if (content) ReplacedSince() else ApiError(409, "This item changed. Refresh and try again.", "stale")
    }

    /*
     * The same row from its folder's listing, for one the feed has nothing new of and the mirror no longer gives back: held in full
     * from there (`mend`). Null when it isn't listed there as it is held.
     */
    private fun servedAgain(item: Opened): NodeView? {
        val ws = item.node.workspaceId
        try { list(item.node.parentId ?: item.id, ws, fresh = true) } catch (_: NotFound) { return null }
        return nodes.row(ws, item.id)?.node?.wholeOrNull()
    }

    /* `row` in full, for what is said of it on screen after a Try again; null when it can't be had, or is another row by now. */
    internal fun readRow(row: NodeView): NodeView? = nodes.row(row.workspaceId, row.id)?.takeIf { it.node.sealed == row.sealed }
        ?.let { runCatching { inFull(it).node }.getOrNull() }?.takeIf { it.sealed == row.sealed }

    /*
     * Rows held here that the mirror no longer gives back, of those the server just served as they are held: held in full from now
     * on, as served. A listing would otherwise leave each as it is, for there is nothing new in it. Read back in one go.
     */
    private fun mend(served: List<NodeView>) {
        val same = served.mapNotNull { row -> nodes.row(row.workspaceId, row.id)?.takeIf { !it.node.atHand && sameRecords(it.node, row) }?.let { it to row } }
        same.map { it.first.node }.whole().zip(same) { read, (held, row) -> if (read == null) nodes.replace(held, held.copy(node = row)) }
    }

    private fun Opened.wholeOrNull(): NodeView? = node.wholeOrNull()

    /* The key this very row's envelope opens to; null where that can't be told here. In a family folder, the ledger's, while it is this row's. */
    internal fun rowKey(node: NodeView): ByteArray? = runCatching {
        val ws = node.workspaceId
        if (isFamilyWorkspace(ws)) return if (areaLedger.holdsKeyOf(ws, servedKey(node))) areaLedger.nodeKey(ws, node.id)?.key else null
        nodeOpen(NodeKeyContext(ws, node.id, node.parentId ?: ws, node.parentKeyEpoch, node.keyEpoch), parentKeyFor(node), base64urlDecode(node.keyEnvelope))
    }.getOrNull()

    /* Whether `key` is the one this row's name is sealed under. */
    internal fun opens(node: NodeView, key: ByteArray): Boolean = runCatching {
        metadataOpen(MetadataContext(node.workspaceId, node.id, node.metadataVersion), key, base64urlDecode(node.metadataEnvelope))
    }.isSuccess

    private fun sealRecord(held: Opened, change: (NodeMetadata) -> NodeMetadata): Opened {
        // In full through the write: its answer has no version, and is kept with this one's.
        val item = inFull(held)
        val id = item.id
        val family = familyTarget(item.node.workspaceId)
        // In a family folder only the ledger's writable key, at the epoch it was opened at.
        val key = if (family) writableKey(item) else nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val metadata = change(wholeMetadata(item))
        val name = sealedName(item, metadata, key, family)
        sendingIntoFamily(item.node.workspaceId)
        val node = api.rename(id, item.node.workspaceId, name.metadataVersion, name.keyEpoch, name.metadataEnvelope, name.metadataSignature, name.changeSeq)
        return adoptWritten(node.keepingVersionOf(item), key, metadata, item.node.workspaceId, id).also { foldersChanged(listOf(item.node.parentId, it.node.parentId)) }
    }

    /* `item`'s record sealed again as `metadata`, as a rename sends it, or a new version's completion. */
    private fun sealedName(named: Opened, metadata: NodeMetadata, key: ByteArray, family: Boolean): DriveApi.CompletedName {
        val item = inFull(named)
        val next = item.node.metadataVersion + 1uL
        // The type, size and date are carried over into the re-signed record: signed as it checked, never vouched for blind;
        // in a family folder as its member list judges it.
        val prior = if (family) familyPrior(FamilySync.metadataRecord(item.node), item.node.workspaceId) else replacedNamePrior(item)
        val sealed = metadataSeal(MetadataContext(item.node.workspaceId, item.id, next), key, metadata)
        return DriveApi.CompletedName(item.node.metadataVersion, item.node.keyEpoch, base64urlEncode(sealed),
            signMetadata(item.node.workspaceId, item.id, if (item.isFolder) NodeKind.FOLDER else NodeKind.FILE, next, sealed, prior), seen(item.node, key))
    }

    /* A node's key wrapped under a new parent's; both in one workspace, or the envelope would name the wrong one. */
    private fun rewrap(moved: Opened, into: Opened): DriveApi.Rewrapped {
        val (item, parent) = inFull(moved) to inFull(into)
        // The key this row's own envelope holds, under another folder: the same key, and said so. Otherwise neither is.
        // In a family folder that is the key the ledger wraps, below.
        val held = if (isFamilyWorkspace(item.node.workspaceId)) areaLedger.nodeKey(item.node.workspaceId, item.id)?.key else nodes.key(item)
        val seen = held?.let { seen(item.node, it) }
        fun wrapped(envelope: ByteArray) = DriveApi.Rewrapped(parent.node.keyEpoch, base64urlEncode(envelope), item.node.keyEpoch, seen, sameKey = seen != null)
        if (!parent.node.workspaceId.equals(item.node.workspaceId, ignoreCase = true)) throw ApiError(400, "Move it within one drive.")
        // The key choke point of a move: a family folder's item is re-wrapped by the ledger, under a parent rooted at the
        // folder's current key only; never a family folder's key wrapped outside it.
        if (familyTarget(item.node.workspaceId)) {
            requireGuardKept(parent.node.workspaceId)
            return try {
                // Never while a walk's batch holds keys pending in this folder (FamilyKeyLocks). The ledger wraps a key only at
                // the epoch it is named at, the item's and the parent's.
                wrapped(FamilyKeyLocks.hold(item.node.workspaceId) { areaLedger.rewrapNode(item.node.workspaceId, item.id, parent.id, parent.node.keyEpoch, item.node.keyEpoch) })
            } catch (refused: com.hushos.core.CoreException) {
                throw FamilyFailure(FamilyWords.keyChangeWords(refused.message.orEmpty()))
            }
        }
        val key = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val parentKey = nodes.key(parent) ?: throw ApiError(500, "Open the containing folder first.")
        // The epochs sent are the rows', so each key has to be its row's (a key change running here holds new keys beside rows
        // it hasn't sent): another one named as the row's would pass the server's check and replace the item's envelope.
        if (!opensUnder(item.node, key) || !opensUnder(parent.node, parentKey)) throw ApiError(409, "This item changed. Refresh and try again.", "stale")
        return wrapped(nodeWrap(NodeKeyContext(item.node.workspaceId, item.id, parent.id, parent.node.keyEpoch, item.node.keyEpoch), parentKey, key))
    }

    /* Whether `key` is the one this row's records are sealed under, so the key its `keyEpoch` names: it opens the name record. */
    private fun opensUnder(node: NodeView, key: ByteArray): Boolean = runCatching {
        metadataOpen(MetadataContext(node.workspaceId, node.id, node.metadataVersion), key, base64urlDecode(node.metadataEnvelope))
    }.isSuccess

    /* As `resolve(id)`, or with a drive given exactly its own item of this id (`exactRow`). */
    private fun itemOf(drive: String?, id: String): Opened = if (drive == null) resolve(id) else exactRow(drive, id)

    fun move(id: String, parentId: String, drive: String? = null): Opened = writing {
        try { moveOnce(id, parentId, drive) } catch (error: ApiError) {
            if (error.status != 409 || error.code != "stale") throw error
            // It, or the folder it goes to, got new keys since it was listed: both looked up again, and wrapped once more, as an
            // upload is (movingInto).
            val ws = itemOf(drive, parentId).node.workspaceId
            familyOf(ws)?.let { group -> catchUpFamily(group) }
            val listed = itemOf(drive, id)
            val into = itemOf(drive, parentId)
            // Refused here, before anything went (rewrap): a key change running on this phone, which the feed knows nothing of.
            val sent = listOf(listed, into).all { row -> row.wholeOrNull()?.let { opensUnder(it, nodes.key(row) ?: ByteArray(0)) } != false }
            for (folder in setOfNotNull(parentId, listed.node.parentId)) list(folder, ws, fresh = true)
            // Nothing in either folder says why: it went somewhere else meanwhile, and the feed says where.
            if (sent && nodes.row(ws, id)?.node?.changeSeq == listed.node.changeSeq && nodes.row(ws, parentId)?.node?.keyEpoch == into.node.keyEpoch) readAgain(listed)
            moveOnce(id, parentId, drive)
        }
    }

    private fun moveOnce(id: String, parentId: String, drive: String?): Opened {
        // In full through the write: its answer has no version, and is kept with this one's.
        val item = inFull(itemOf(drive, id))
        val parent = itemOf(drive, parentId)
        // Within one family folder through the ledger (rewrap); across spaces nothing moves.
        familyTarget(item.node.workspaceId)
        familyTarget(parent.node.workspaceId)
        val key = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val wrapped = rewrap(item, parent)
        sendingIntoFamily(item.node.workspaceId)
        val node = api.move(id, item.node.workspaceId, parent.id, wrapped)
        // Both listings change: the folder it left and the one it entered.
        return adoptWritten(node.keepingVersionOf(item), key, item.metadata, item.node.workspaceId, id).also { foldersChanged(listOf(item.node.parentId, parent.id)) }
    }

    /* What copies of these are called in a folder, in that order: "name (copy)" where a name is taken there (`copy_names`). */
    fun copyNames(names: List<String>, folderId: String): List<String> {
        val folder = resolve(folderId)
        return com.hushos.core.copyNames(names, listedNow(folder.id, folder.node.workspaceId).rows.map { it.name })
    }

    /*
     * A copy under `parentId`: the server keeps the object; the envelopes are resealed here under a fresh node key.
     * Folders go node by node. Each record is checked first, as a reading would: the copy is signed with the ordinary
     * statement where its source verified, the saved one where it was saved from a link, re-sealed otherwise. Without
     * a trust set nothing is copied. What in a folder doesn't open here is left out and said (CopiedInPart), the rest copied.
     * `room`: who waits with it where the server has no room yet, for as long as that takes (MakingRoom). Without, it is refused.
     * `begun`: what an earlier try made of it, which this one goes on from and adds to.
     */
    fun copy(id: String, parentId: String, name: String? = null, trust: Trust? = null, room: com.hushos.app.data.transfers.RoomWait? = null, begun: PasteBegun = PasteBegun()): Opened =
        writing { leavingOut { left -> copyInside(id, parentId, name, Copying(trust, room, left), begun)!! } }

    /* The folder `begun` made of `id`, if it is still where it was made as the server has it now. Null once it isn't: it is made anew. */
    private fun standing(begun: PasteBegun, id: String, parentId: String): Opened? {
        val made = begun.folder(id, parentId) ?: return null
        val now = listedNow(parentId, workspaceOf(parentId))
        now.rows.firstOrNull { it.id == made && it.isFolder }?.let { return it }
        // There, and it doesn't open here now: what is in it isn't made a second time.
        if (now.unread.any { it.id == made && it.trashedAt == null }) throw ItemUnreadable()
        return null
    }

    /* A copy under way. `waits`: how often it has waited for room. What was looked up before a wait is looked up again after it. */
    private class Copying(var trust: Trust?, val room: com.hushos.app.data.transfers.RoomWait?, val left: () -> Unit) { var waits = 0 }

    /*
     * One item, and what is in it. A file the server has no room for is waited with, and goes on as the same file. Null only for one
     * in a folder that is copied (`within`), which isn't in that folder any more after the wait.
     */
    private fun copyInside(id: String, parentId: String, name: String?, copying: Copying, begun: PasteBegun, within: Boolean = false): Opened? {
        var waited = false
        try {
            while (true) {
                try {
                    return copyOnce(id, parentId, name, copying, begun).also { if (!it.isFolder) copying.room?.made() }
                } catch (full: com.hushos.app.data.transfers.MakingRoom) {
                    val room = copying.room ?: throw full
                    if (!waited) room.making(true)
                    waited = true
                    val there = waitWith(id, parentId, full.waitMs, room)
                    copying.trust = null
                    copying.waits++
                    if (!there && within) return null
                }
            }
        } finally {
            if (waited) copying.room?.making(false)
        }
    }

    /*
     * The pause of an item the server has no room for. It is outside the write, which holds nothing up meanwhile, and what the write
     * decided at its start is decided again after it: the folder it goes into, the item, and this person's right there, all as the
     * server has them by then. A look that gets no answer waits on. A family's folder that closed meanwhile is said in its own words.
     * Whether the item is still where it was.
     */
    private fun waitWith(id: String, parentId: String, ms: Long, room: com.hushos.app.data.transfers.RoomWait): Boolean {
        // Known before the pause: a family let go of takes its rows along, and may be open again after it.
        val ws = resolve(parentId).node.workspaceId
        val was = resolve(id).node
        fun listed(folderId: String) = nodes.row(was.workspaceId, folderId) != null
        val within = was.parentId?.takeIf(::listed)
        var there = true
        outsideWrite {
            while (true) {
                room.pause(ms) { closed }
                try {
                    requireAtHead()
                    familyOf(ws)?.let { group -> catchUpFamily(group) }
                    val into = list(parentId, ws, fresh = true)
                    if (within == null) break
                    there = (if (within == parentId) into else list(within, was.workspaceId, fresh = true)).rows.any { it.id == id }
                    // Moved: its key is wrapped in another folder's now.
                    if (!there) nodes.row(was.workspaceId, id)?.node?.parentId?.takeIf { it != within && it != parentId && listed(it) }?.let { list(it, was.workspaceId, fresh = true) }
                    break
                } catch (error: Exception) {
                    if (com.hushos.app.data.drive.noAnswer((error as? com.hushos.app.data.drive.NotCaughtUp)?.cause ?: error)) continue
                    familyTarget(ws)
                    throw error
                }
            }
        }
        decideAfresh()
        return there
    }

    private fun copyOnce(id: String, parentId: String, name: String?, copying: Copying, begun: PasteBegun): Opened {
        val unused = unusedNumbers.take("copy:$id:$parentId")
        val source = resolve(id)
        val parent = resolve(parentId)
        val ws = parent.node.workspaceId
        // Within one family folder through its ledger, as iOS copies: keys the ledger makes, each record signed as the family's
        // member list judges it. A copy never crosses between a family folder and anywhere else (only Move does, moveAcross):
        // refused before anything is read or sent.
        val family = familyTarget(ws)
        if (!source.node.workspaceId.equals(ws, ignoreCase = true)) {
            refuseFamilyWrite(source.node.workspaceId)
            if (family) throw FamilyUnavailable()
        }
        if (!family) nodes.key(parent) ?: throw ApiError(500, "Open the containing folder first.")
        val newName = typedName(name ?: source.name)
        val checked = if (family) null else copying.trust ?: trustForWrite().also { copying.trust = it }
        // Read back once, for who signed it, what is in it and what its record says.
        val full = if (source.isFolder && checked == null) source else inFull(source)
        val prior = if (checked != null) Prior.of(full.node, checked) else movePrior(full)
        if (source.isFolder) {
            val before = standing(begun, source.id, parent.id)
            // The folder it goes into may be in this very one by now, which the look above hears of: it would copy its own copy.
            if (descends(parent.id, source.id)) throw Refused("Nothing was copied", "Can’t paste a folder into itself.")
            val made = before
                ?: createFolder(parent.id, newName, prior, source.metadata.attributes, copyWithin = family, last = { copying.room?.going() }).also { begun.madeFolder(source.id, parent.id, it.id) }
            val listed = list(source.id, source.node.workspaceId.takeIf { family })
            repeat(listed.unread.size) { copying.left() }
            var waits = copying.waits
            var since: Map<String, Opened>? = null
            for (child in listed.rows) {
                if (begun.hasFile(child.id, made.id)) continue
                // One before it waited: what is still to come, as it is listed now. One that is gone from here since is left out.
                if (copying.waits != waits) since = list(source.id, source.node.workspaceId, fresh = true).rows.associateBy { it.id }
                waits = copying.waits
                val now = if (since == null) child else since[child.id]
                if (now == null || !contentOpens(now) || copyInside(now.id, made.id, null, copying, begun, within = true) == null) copying.left()
            }
            return made
        }
        val version = source.node.currentVersion ?: throw NotFound("This file has no content yet.")
        // Saved again while it waited, or since it didn't fit. The web's request names the version all along.
        if (!begun.asks(source.id, version.id)) throw changedSince()
        val opened = openVersion(full)
        val stands = familyEpoch(ws)
        val epoch = unused?.ifFor(parent, stands) ?: newEpoch(ws, family)
        val madeNode = IdField.NODE.mint(ws)
        val madeVersion = IdField.VERSION.mint(ws)
        val newId = madeNode.id
        val versionId = madeVersion.id
        // A family node's key the ledger made (dropped if the server never takes the copy); elsewhere a fresh one under the parent's.
        val (key, keyEnvelope) = newNodeKey(newId, parent, epoch, family)
        try {
            val metadata = wholeMetadata(full).copy(name = newName)
            val metadataEnvelope = metadataSeal(MetadataContext(ws, newId, 1uL), key, metadata)
            val contentKeyEnvelope = versionReseal(
                VersionContext(ws, newId, versionId, version.objectId), version.contentSuite, key,
                ContentKey(opened.content.key, opened.content.plaintextSize, opened.content.thumbnailBytes),
            )
            // Signed over the copy's node and version, the source version's object and its content suite.
            val request = JSONObject().put("sourceVersionId", version.id)
                .put("node", JSONObject().putId(madeNode).put("parentId", parent.id).put("parentKeyEpoch", parent.node.keyEpoch.toLong()).put("keyEpoch", epoch.toLong())
                    .put("keyEnvelope", base64urlEncode(keyEnvelope)).put("metadataEnvelope", base64urlEncode(metadataEnvelope))
                    .put("metadataSignature", signCopiedMetadata(ws, newId, NodeKind.FILE, metadataEnvelope, prior)))
                .putId(madeVersion).put("contentKeyEnvelope", base64urlEncode(contentKeyEnvelope)).put("keyId", base64urlEncode(historyKeyId(key)))
                .put("versionSignature", signCopiedVersion(ws, newId, versionId, version.objectId, version.contentSuite, contentKeyEnvelope, prior))
            sendingIntoFamily(ws)
            // Cancelled while it was made ready, which may have asked the server for much: nothing between this look and the request.
            copying.room?.going()
            val node = api.copy(source.id, ws, request)
            begun.madeFile(source.id, parent.id)
            return adoptWritten(node, key, metadata, ws, newId).also { foldersChanged(listOf(parent.id)) }
        } catch (error: Exception) {
            // The server didn't take it: the key the ledger made for it goes (the web's forgetNodeKey).
            if (family) areaLedger.forgetNodeKey(ws, newId)
            // Somebody else's drive, which nothing this person deletes makes room in (`upload` says it so too).
            if (error is ApiError && error.status == 402 && !ownPlace(ws)) throw SharedFolderFull()
            if (error is com.hushos.app.data.transfers.MakingRoom) unusedNumbers.keep("copy:$id:$parentId", com.hushos.app.data.transfers.UnusedNumbers.Number(parent, stands, epoch))
            throw error
        }
    }

    fun trash(id: String, drive: String? = null) = writing {
        val item = itemOf(drive, id)
        val parent = item.node.parentId
        val workspace = sendTrash(item)
        remove(workspace, id)
        foldersChanged(listOf(parent))
    }

    /*
     * Move to Trash for a row that doesn't open here, the one thing that may be done with it: by its id, in the workspace it
     * was listed in, with nothing sealed or read. Only while it is still what was listed: one that opened since, or went, is
     * looked at again first. A family folder takes it as any trash, only while this device may write there.
     */
    fun trashUnread(node: NodeView): NodeView? = writing {
        val ws = node.workspaceId
        if (nodes.unread(ws, node.id)?.parentId != node.parentId) throw Refused("Nothing was changed", "This item changed. Refresh and try again.")
        familyTarget(ws)
        sendingIntoFamily(ws)
        api.trash(node.id, ws).also {
            remove(ws, node.id)
            foldersChanged(listOf(node.parentId))
        }
    }

    /* Its Undo: back in place by its id, as the server kept it. Nothing is sealed here either. */
    fun restoreUnread(node: NodeView) = writing {
        familyTarget(node.workspaceId)
        sendingIntoFamily(node.workspaceId)
        nodes.putUnread(api.restore(node.id, node.workspaceId, null).also { checkWritten(it, node.workspaceId, node.id) })
        foldersChanged(listOf(node.parentId))
    }

    /* The single route's trash, without forgetting the row: its workspace, for the caller to forget it once the lists let go. */
    private fun sendTrash(item: Opened): String {
        // Nothing is sealed, but a family folder takes it only while this device may write there.
        familyTarget(item.node.workspaceId)
        sendingIntoFamily(item.node.workspaceId)
        api.trash(item.id, item.node.workspaceId)
        return item.node.workspaceId
    }

    /*
     * Move to Trash for many, one outcome per id in order, `moved` told of each id as its request's
     * answer lands: the one place a selection reaches the server. The batch route, 200 ids a
     * request and a request per workspace (TrashBatches.kt); one request an item on a server
     * without it. What moved leaves this device's rows at once.
     */
    suspend fun trashMany(ids: List<String>, moved: (List<String>) -> Unit = {}): List<Result<TrashMove>> = caughtUp(ids.size) { writingSuspend {
        val all = ids.map { id -> id to (nodes.find(id)?.node?.workspaceId ?: runCatching { resolve(id).node.workspaceId }.getOrDefault(workspaceId)) }
        // A family folder takes it only while this device may write there: a refusal (a guard owed, keys changed) is each
        // of its items' failure, said as any batch's, and the rest go on.
        val refused = refusedWorkspaces(all.map { it.second })
        val items = all.filter { it.second.lowercase() !in refused }
        val workspaces = items.toMap()
        // Read before the rows are forgotten: the folders whose listings lose what moved.
        val parentsOf = ids.associateWith { id -> nodes.find(id)?.node?.parentId ?: parents[id] }
        trashInBatches(
            items,
            send = { ws, chunk -> api.trashBatch(ws, chunk) },
            // One request an item: each row leaves the lists, then this device forgets it, as for a batch.
            sequential = { chunk ->
                trashEach(chunk, { id -> sendTrash(resolve(id)) }) { id -> moved(listOf(id)); workspaces[id]?.let { remove(it, id) } }
                    .map { outcome -> outcome.map { TrashMove.TRASHED } }
            },
            ancestors = { id -> nodes.find(id)?.let { ancestorIds(it) }.orEmpty() },
            // Called after `moved`: the row leaves the lists first, then this device forgets it.
            forget = { landed -> for (id in landed) workspaces[id]?.let { remove(it, id) } },
            moved = { landed -> moved(landed.map { it.first }) },
        ).also { outcomes -> foldersChanged(items.filterIndexed { index, _ -> outcomes[index].isSuccess }.map { parentsOf[it.first] }.distinct()) }
            .let { outcomes -> mergeRefused(all.map { it.second }, refused, outcomes) }
    } }

    /*
     * A batch behind the write precondition (requireAtHead), checked before anything of it is sent: refused, or the session
     * found ended on the way, each item fails with that, as any batch says a failure (an ended session is then signed out
     * by the batch's caller, as for any item's 401). Nothing is thrown out of the batch for it.
     */
    private inline fun <T> caughtUp(count: Int, batch: () -> List<Result<T>>): List<Result<T>> {
        try {
            requireAtHead()
        } catch (error: Exception) {
            if (error !is NotCaughtUp && error !is NotAuthenticated) throw error
            return List(count) { Result.failure(error) }
        }
        return batch()
    }

    /* The workspaces of a batch whose family folders may not be written now, each with its refusal (an ended session ends the batch). */
    private fun refusedWorkspaces(workspaces: List<String>): Map<String, Exception> {
        val refused = HashMap<String, Exception>()
        for (ws in workspaces.distinct()) try {
            familyTarget(ws)
        } catch (error: Exception) {
            if (error is NotAuthenticated) throw error
            refused[ws.lowercase()] = error
        }
        return refused
    }

    /* A batch's outcomes in its items' order: a refused workspace's items failed with its refusal, the rest as sent. */
    private fun <T> mergeRefused(workspaces: List<String>, refused: Map<String, Exception>, sent: List<Result<T>>): List<Result<T>> {
        val outcomes = sent.iterator()
        return workspaces.map { ws -> refused[ws.lowercase()]?.let { Result.failure(it) } ?: outcomes.next() }
    }

    /*
     * Undo for trashMany: the items back in place through the batch route (folders before what is
     * in them, `parent-trashed` tried again once the rest landed), or one request an item on a
     * server without it. One outcome per item in order, the restored row on success; `back` hears
     * each row as it lands.
     */
    suspend fun restoreMany(asked: List<Opened>, back: (Opened) -> Unit = {}): List<Result<Opened>> = caughtUp(asked.size) { writingSuspend {
        // Back in place (a trash's Undo), in a family folder only while this device may write there: a refusal is each of
        // its items' failure, said as any Undo's, and the rest come back.
        val refused = refusedWorkspaces(asked.map { it.node.workspaceId })
        val items = asked.filter { it.node.workspaceId.lowercase() !in refused }
        val given = items.associateBy { it.id }
        val rows = java.util.concurrent.ConcurrentHashMap<String, Opened>()
        val outcomes = restoreInBatches(
            items.map { it.id to it.node.workspaceId },
            depth = { id -> ancestorIds(given.getValue(id)).count { it in given } },
            send = { ws, chunk ->
                api.restoreBatch(ws, chunk).onEach { answer -> if (answer is Restored) rows[answer.id] = restoredRow(given.getValue(answer.id), answer.changeSeq) }
            },
            sequential = { chunk -> chunk.map { id -> runCatching { rows[id] = restore(TrashItem(given.getValue(id), false)) } } },
            back = { id -> rows[id]?.let(back) },
        )
        foldersChanged(rows.values.map { it.node.parentId }.distinct())
        mergeRefused(asked.map { it.node.workspaceId }, refused, items.mapIndexed { index, item -> outcomes[index].map { rows.getValue(item.id) } })
    } }

    /* The folders above an item, nearest first, as far as this device knows them. */
    private fun ancestorIds(item: Opened): List<String> {
        val chain = ArrayList<String>()
        var cursor = item.node.parentId
        while (cursor != null && chain.size < 256) {
            chain.add(cursor)
            cursor = nodes.find(cursor)?.node?.parentId ?: parents[cursor]
        }
        return chain
    }

    /* A row the batch put back: the one this device holds, out of the trash, with the server's change number. */
    private fun restoredRow(item: Opened, changeSeq: Int): Opened {
        val ws = item.node.workspaceId
        val family = isFamilyWorkspace(ws) && WriteIntent.decision(ws) == true
        // A family Undo's reply passes the write's reply gate before anything is opened, kept or shown, and its row is
        // opened again under the write's own count, so a forget since it began keeps nothing and shows nothing.
        if (family) synchronized(familyCopiesLock) { requireWriteStands(ws) }
        val row = nodes.row(ws, item.id) ?: (if (family) open(item.node) else runCatching { open(item.node) }.getOrNull()) ?: item
        val key = nodes.key(row) ?: return row.copy(node = row.node.copy(trashedAt = null, changeSeq = changeSeq))
        return adopt(row.node.copy(trashedAt = null, changeSeq = changeSeq), key, row.metadata)
    }

    /*
     * Back where it was, or under the root when its old folder is in the trash too. A family folder's item goes under that
     * folder's own top folder (`top`, as its family's check names it), its key wrapped again by the ledger, which refuses a
     * top folder that isn't the committed one or an item a key change hasn't reached; never under this account's. From the Trash, `gate` is as purge's.
     */
    fun restore(entry: TrashItem, top: String? = null, gate: TrashGate? = null): Opened = writing {
        val ws = entry.item.node.workspaceId
        gate?.let { requireIn(it, ws) }
        val family = isFamilyWorkspace(ws)
        if (family && entry.parentTrashed && top == null) throw FamilyUnavailable()
        familyTarget(ws)
        val item = nodes.row(ws, entry.item.id) ?: open(entry.item.node)
        // What is held may be the last to have its version's envelope: read before the answer, which has none.
        val before = item.node.wholeOrNull()?.let { item.copy(node = it) } ?: item
        val key = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val toRoot = if (entry.parentTrashed) (if (family) familyTop(top!!, ws) else resolve(rootId)).let { root -> rewrap(item, root) } else null
        sendingIntoFamily(item.node.workspaceId)
        val node = api.restore(item.id, item.node.workspaceId, toRoot) { gate?.allowed?.let(::requireAllowed) }
        adoptWritten(node.keepingVersionOf(before), key, item.metadata, item.node.workspaceId, item.id).also { foldersChanged(listOf(it.node.parentId)) }
    }

    /* The Trash a write was asked for from, held to: My files' is this account's own drive, a family's that family's folders. */
    private fun requireIn(gate: TrashGate, ws: String) {
        if (gate.groupId == null) {
            if (isFamilyWorkspace(ws) || !ws.equals(workspaceId, ignoreCase = true)) throw Refused("Nothing was changed", "This isn’t in your Trash.")
        } else if (!isFamilyWorkspace(ws) || !gate.groupId.equals(familyOf(ws), ignoreCase = true)) {
            throw com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
        }
    }

    private fun requireAllowed(allowed: () -> Boolean) {
        if (!allowed()) throw com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
    }

    /* A family folder's top folder as the server has it now, opened by the ledger: never an own folder with its id. */
    private fun familyTop(id: String, ws: String): Opened {
        val page = api.children(id, ws, null)
        if (!page.folder.id.equals(id, ignoreCase = true) || !page.folder.workspaceId.equals(ws, ignoreCase = true) || page.ancestors.isNotEmpty()) {
            throw com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
        }
        return open(page.folder, replace = true)
    }

    /*
     * Deleted forever: exactly this row, in its own workspace, and only from the Trash it was confirmed in (`gate`). A family
     * folder takes it only while this device may write there, asked again as it is sent (the final gate), and `gate.allowed`
     * before each send, the one after a lost answer too. `waiting`: what the question said waits in it, sent through links; with
     * more there by now the server refuses (`FilesWaiting`), as it does where nothing was said and something waits.
     */
    fun purge(item: Opened, gate: TrashGate, waiting: List<com.hushos.core.WaitingTold> = emptyList()) = writing {
        val ws = item.node.workspaceId
        requireIn(gate, ws)
        deletingForGood(ws, gate.allowed) { family, last ->
            api.purge(item.id, ws, waiting, last)
            if (!family) cataloguePurged.add(item.id)
            remove(ws, item.id)
        }
    }

    /* One batch of what was `shown` of this account's own Trash; `gate` as purge's. The catalogue lists what went until the feed says so: the server is asked meanwhile. */
    fun emptyTrash(shown: com.hushos.app.data.drive.TrashShown, gate: TrashGate): EmptyTrashResult = try { api.emptyTrash(workspaceId, shown) { requireAllowed(gate.allowed) } } finally { trashMoved() }

    /* The server's Trash isn't what the catalogue has: `ownTrash` asks the server, until a pull begun from now on is filed. */
    fun trashMoved() {
        emptyings.incrementAndGet()
        catalogueFiled = null
    }

    /*
     * An earlier version made the current one again, as a new one on top (`restored`, Versions.kt). In a family folder as the
     * family's write (familyTarget at entry, the final gate before it is sent), so a folder that may not be written here takes nothing.
     */
    fun restoreVersion(version: VersionListView, id: String): Opened = writing { restored(version, resolve(id)) }

    /* As `rename(workspaceId, id, name)`: exactly that file, never the own drive's of the same id. */
    fun restoreVersion(version: VersionListView, workspaceId: String, id: String): Opened = writing { restored(version, exactRow(workspaceId, id)) }

    /* A JPEG for the lists, the grid and the picker, 512px on the long edge as the web makes one at upload; null when neither an image nor a video, or too big. */
    fun makeThumbnail(file: File, name: String, mime: String?): ByteArray? =
        // As the lists tell them: by its name where its type says nothing. A copy on its way has no name of its own.
        when (ItemKind.file(name, mime)) {
            ItemKind.IMAGE -> pictureOf(file)
            ItemKind.VIDEO -> VideoFrame.of(file)
            else -> null
        }?.let(::makeThumbnail)

    internal fun makeThumbnail(bitmap: Bitmap): ByteArray? {
        // Size first, then quality, as the web does: a sharp picture a little smaller beats a large smeared one.
        for (edge in intArrayOf(512, 384, 256, 192, 128)) {
            val scale = minOf(1f, edge.toFloat() / maxOf(bitmap.width, bitmap.height))
            val scaled = if (scale < 1f) Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt().coerceAtLeast(1), (bitmap.height * scale).toInt().coerceAtLeast(1), true) else bitmap
            // JPEG has no alpha: transparent images sit on the sheet colour, not on black.
            val small = Bitmap.createBitmap(scaled.width, scaled.height, Bitmap.Config.ARGB_8888).also { flat ->
                val canvas = android.graphics.Canvas(flat)
                canvas.drawColor(0xFFFCFBF7.toInt())
                canvas.drawBitmap(scaled, 0f, 0f, null)
            }
            for (quality in intArrayOf(82, 70, 58)) {
                val out = ByteArrayOutputStream()
                small.compress(Bitmap.CompressFormat.JPEG, quality, out)
                if (out.size() <= 65_536) return out.toByteArray()
            }
        }
        return null
    }

    private fun pictureOf(file: File): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        if (bounds.outWidth <= 0) return null
        var sample = 1
        while (bounds.outWidth / sample > 1024 || bounds.outHeight / sample > 1024) sample *= 2
        return BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = sample })
    }

    /*
     * How metadata re-signed over a record that existed is signed (a new version keeps its name; a rename keeps its
     * type, size and date): as that record checks. Verified stays ordinary, saved from a link stays saved, anything
     * else is re-sealed. Without the trust set it throws (an upload waits and is tried again) rather than vouching for
     * what nobody checked.
     */
    private fun replacedNamePrior(replacing: Opened): Integrity = namePrior(replacing.node)

    internal fun namePrior(node: NodeView): Integrity {
        val verdict = metadataVerdict(node, trustForWrite())
        if (verdict == Integrity.UNCHECKED) throw TrustUnavailable()
        return verdict
    }

    /*
     * A file's bytes as a new node under `parentId`, or a new version of `replacing`; a thumbnail rides after the last
     * chunk. `copy`: set when the bytes and name are a copy of a record that existed before (a copy across drives, a
     * save from a link), which decides how the new node is signed; see Prior. Every id is minted in the workspace
     * written to, fresh for each call: an attempt that stops starts over with new ids and seeds. `attributes`: a copy's
     * source's, for a new node; a new version keeps the replaced file's whatever is passed.
     */
    /*
     * Every reservation goes through Reservations: on record from `begin` until definitely settled. `job`: the queued
     * job this upload runs in ("" outside one); it never reserves while an older record of that job is unsettled.
     */
    /*
     * `moveOf`: the file this upload moves here from another of this person's workspaces (their own files, their family's
     * folders), which the server deletes in the transaction that completes the upload (see moveAcross).
     * `copied`: what this account's own photo value said of a copy's source (ownPhoto). The value itself is always the new bytes'.
     */
    fun upload(file: File, name: String, mime: String?, parentId: String, replacing: Opened?, thumbnail: ByteArray? = null, copy: Prior? = null,
               attributes: Map<String, String> = emptyMap(), job: String = "", copied: PhotoDetails? = null, moveOf: MoveOf? = null,
               onBegun: (String) -> Unit = {}, held: Opened? = null, progress: (Float) -> Unit = {}): Opened = writing {
        try {
            // `onBegun` hears the node once the server took the begin (a queued job's pending row is that node's).
            val plain = Plain.OnDisk(file)
            saying(plain, name, mime, copied, job) { photo ->
                uploadInside(plain, photo, name, mime, parentId, replacing, thumbnail, copy, attributes, job, moveOf, progress, onBegun = { onBegun(it.nodeId) }, held = held)
            }
        } catch (error: ApiError) {
            // Refused for room in someone's shared folder: that is its owner's storage, never this person's to make room in.
            val ws = (replacing ?: held)?.node?.workspaceId ?: workspaceOf(parentId)
            if (error.status == 402 && !ownPlace(ws)) throw SharedFolderFull()
            throw error
        }
    }

    /*
     * One the phone keeps for a folder in somebody else's drive (TransferQueue.hold), for the first time or again: into that very
     * folder of `drive`, whatever else here has its id, and over `replaced` (a file and the version the person saw) only while the
     * folder still lists it at that version. After a start nothing of the share is open yet. `job`: its key, kept by every try.
     */
    fun uploadKept(file: File, name: String, mime: String?, folderId: String, drive: String, replaced: Pair<String, String?>?, thumbnail: ByteArray?, job: String,
                   progress: (Float) -> Unit = {}): Opened {
        if (nodes.row(drive, folderId) == null) openShareOf(folderId, drive)
        val listed = if (nodes.row(drive, folderId) == null || replaced != null) list(folderId, drive, fresh = true).rows else emptyList()
        val folder = nodes.row(drive, folderId) ?: throw NotFound("This folder no longer exists.")
        val over = replaced?.let { (id, version) ->
            val now = listed.firstOrNull { it.id == id } ?: throw NotFound("This item no longer exists.")
            if (now.node.currentVersion?.id != version) throw com.hushos.app.data.drive.Refused("Something changed", com.hushos.app.data.families.FamilyUploads.VERSION_MOVED)
            now
        }
        return upload(file, name, mime, folderId, over, thumbnail, job = job, held = folder, progress = progress)
    }

    /*
     * `send`, with what the bytes say of themselves (PhotoValue.kt). Bytes that turn out to be others as they are sent go once
     * more, saying nothing of themselves. A queued job's reading is kept while it waits for a key change: it isn't read again
     * at each look.
     */
    private fun saying(plain: Plain, name: String, mime: String?, copied: PhotoDetails?, job: String, send: (PhotoDetails) -> Opened): Opened {
        val photo = photosRead[job] ?: photoRead(plain, name, mime, copied)
        if (job.isNotEmpty()) photosRead[job] = photo
        val sent = try { send(photo) } catch (_: SourceChanged) {
            val unread = photoUnread(wellFormed(name), mime?.let(::wellFormed))
            if (job.isNotEmpty()) photosRead[job] = unread
            send(unread)
        }
        photosRead.remove(job)
        return sent
    }
    private val photosRead = ConcurrentHashMap<String, PhotoDetails>()

    /* The ids a result's upload was begun under, for its run's row (SaveRuns.kt). */
    /* `versionId`: the version this upload publishes, as minted (a completion answered from a listing may show a newer one by then). */
    data class BegunIds(val workspaceId: String, val uploadId: String, val nodeId: String, val versionId: String? = null)

    /*
     * A result a tool or an editor produced (the save path, SaveRuns.kt), uploaded from memory: its plaintext is never
     * written to disk, and nothing keeps it to resume. As a new version (`replacing`) it never becomes a conflict copy:
     * unless `startedFrom` is still the file's current version on the server, at begin and at completion, it throws
     * SaveStale naming the version current now, its reservation released. `editSession`: an editor's session and the
     * session's own version this save amends (docs/editing-design.md section 3).
     */
    fun uploadResult(bytes: ByteArray, name: String, mime: String?, parentId: String, replacing: Opened?, startedFrom: String?,
                     copy: Prior?, attributes: Map<String, String> = emptyMap(), thumbnail: ByteArray? = null, modified: Long = System.currentTimeMillis(),
                     onBegun: (BegunIds) -> Unit = {}, onCompleting: (String) -> Unit = {}, progress: (Float) -> Unit = {},
                     held: Opened? = null, editSession: EditSessionSave? = null): Opened =
        uploadProduced(Plain.InMemory(bytes, modified), name, mime, parentId, replacing, startedFrom, copy, attributes, thumbnail, onBegun, onCompleting, progress,
            held, editSession)

    /*
     * A new file a tool streams as it makes it (an extracted file too large to hold, EntryStream), uploaded as a result is:
     * sealed and sent a chunk at a time as it comes, never held whole, never written to disk. Its begin declares the
     * stream's size; a stream that fails or ends short fails the upload, which is aborted (its reservation released) and
     * never completed. It can't be sealed afresh once read: a key change that would need that fails it (EntryStreamFailure.Again).
     */
    fun uploadStreamed(stream: com.hushos.app.data.transfers.EntryStream, name: String, mime: String?, parentId: String, copy: Prior?,
                       attributes: Map<String, String> = emptyMap(), modified: Long = System.currentTimeMillis(), onBegun: (BegunIds) -> Unit = {}, onCompleting: (String) -> Unit = {},
                       progress: (Float) -> Unit = {}, held: Opened? = null): Opened {
        if (stream.started) throw com.hushos.app.data.transfers.EntryStreamFailure.Again()
        return uploadProduced(Plain.Streamed(stream, modified), name, mime, parentId, null, null, copy, attributes, null, onBegun, onCompleting, progress, held)
    }

    private fun uploadProduced(plain: Plain, name: String, mime: String?, parentId: String, replacing: Opened?, startedFrom: String?,
                               copy: Prior?, attributes: Map<String, String>, thumbnail: ByteArray?, onBegun: (BegunIds) -> Unit,
                               onCompleting: (String) -> Unit, progress: (Float) -> Unit, held: Opened?, editSession: EditSessionSave? = null): Opened {
        // Whether `startedFrom` is still current is the server's to say, at begin and at completion: never this phone's row,
        // which may be behind a save it just made.
        try {
            return writing {
                saying(plain, name, mime, null, "") { photo ->
                    uploadInside(plain, photo, name, mime, parentId, replacing, thumbnail, copy, attributes, "", null, progress,
                        expected = replacing?.let { Expected(startedFrom) }, onBegun = onBegun, onCompleting = onCompleting, result = true, held = held,
                        editSession = if (replacing != null) editSession else null)
                }
            }
        } catch (error: ApiError) {
            // Begin refused `stale`, or completion `conflict` (aborted there, its room released). A new file refused so was only
            // its folder's key moving: sealed afresh (SaveRekeyed). For a new version, as the server holds the file now: gone from
            // its folder, or someone else's version current, is stale (never a new file where it was); the same version is only
            // its key having moved, sealed afresh. A family's key-change refusal (KeyChangeConflict) is waited out by the run.
            if (error is KeyChangeConflict || error.status != 409 || (error.code != "stale" && error.code != "conflict")) throw error
            // An editing session's amend refused for the amend alone (its version still current): never a key that moved,
            // so never looked up and sealed again with the amend; the save run saves a new version instead.
            if (error.code == "stale" && error.data?.optBoolean("amendRefused") == true) throw AmendRefused()
            // A completion's `conflicted` only (finishCompleting): "This upload was cancelled" is a 409 `conflict` too.
            val conflicted = error.code == "conflict" && error.data?.optBoolean("conflicted") == true
            if (error.code == "conflict" && !conflicted) throw error
            if (replacing == null) {
                if (conflicted) throw SaveRekeyed()
                throw error
            }
            // The version current now as the server named it (`currentVersionId`, null for a file gone from its folder), or,
            // from a server that doesn't, as it lists the folder.
            val named = error.data?.takeIf { it.has("currentVersionId") }
            val current = if (named != null) {
                if (named.isNull("currentVersionId")) throw SaveStale(null)
                named.getString("currentVersionId")
            } else (servedNode(parentId, replacing.node.workspaceId, replacing.id) ?: throw SaveStale(null)).currentVersion?.id
            if (current != startedFrom) throw SaveStale(current)
            throw SaveRekeyed()
        }
    }

    /*
     * `id` as the server lists it in `folderId` now, never the catalogue's copy; null when it is not there, the folder
     * included (gone, or in the trash: a file there is gone from where it was saved too).
     */
    private fun servedNode(folderId: String, workspaceId: String, id: String): NodeView? {
        var after: String? = null
        do {
            val page = try {
                api.children(folderId, workspaceId, after)
            } catch (gone: NotFound) {
                // DriveApi answers a 404 so, never as an ApiError.
                return null
            } catch (error: ApiError) {
                if (error.status == 409 && error.code == "trashed") return null
                throw error
            }
            page.children.firstOrNull { it.id == id }?.let { return it }
            after = page.nextCursor
        } while (after != null)
        return null
    }

    /* The version a new version must find current at begin, when the save path names the one its work started from. */
    internal data class Expected(val versionId: String?)

    /* An abort of this vault's reservation, applied to the ledger: its record goes only when the answer settled it (true). */
    internal fun abortReserved(uploadId: String, workspaceId: String): Boolean =
        Reservations.aborted(context, uploadId, api.abortUpload(uploadId, workspaceId, afterTheEnd = true))

    /* A record put in with a version, and the metadata it seals. */
    private class LandingName(val sent: DriveApi.CompletedName, val metadata: NodeMetadata) {
        fun holds(node: NodeView) = node.metadataVersion == sent.metadataVersion + 1uL && node.metadataEnvelope == sent.metadataEnvelope
    }

    /* `photo`: what `plain`'s bytes say of themselves, sealed into the record. */
    private fun uploadInside(plain: Plain, photo: PhotoDetails, name: String, mime: String?, parentId: String, replacing: Opened?, thumbnail: ByteArray?, copy: Prior?,
                             attributes: Map<String, String>, job: String, moveOf: MoveOf?, progress: (Float) -> Unit,
                             expected: Expected? = null, onBegun: (BegunIds) -> Unit = {}, onCompleting: (String) -> Unit = {},
                             result: Boolean = false, held: Opened? = null, editSession: EditSessionSave? = null): Opened {
        val unused = if (job.isEmpty()) null else unusedNumbers.take("upload:$job")
        var refusedForRoom: () -> Unit = {}
        // The folder written into: `held`, a save run's checked destination, as the very row it names (workspace and all),
        // never looked up again by id (which answers with the own Drive's row first); else the folder its id resolves to.
        fun destination(): Opened = if (held != null) nodes.row(held.node.workspaceId, held.id) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
            else resolve(parentId)
        // The workspace written to: the replaced file's, or the folder's (a share's subtree is the granter's).
        val ws = replacing?.node?.workspaceId ?: destination().node.workspaceId
        // A family folder takes a file or a new version through its ledger, and a move's copy (moveAcross); a plain copy into
        // one isn't offered.
        // A tool's result (`result`) goes into a family folder signed by its sources, as on the web and iOS.
        val family = if (copy != null && moveOf == null && !result) { refuseFamilyWrite(ws); false } else familyTarget(ws)
        // A new version carries the old name over into metadata signed again: checked before any byte goes up, so an
        // unverified name is re-sealed rather than vouched for, and nothing is uploaded when the check can't run. In a
        // family folder as its member list judges it.
        // A tool's new version (`result`) keeps the name it has: it isn't refused for want of whom to trust.
        val keptName = if (result) null else replacing?.let(::inFull)?.let { if (family) familyPrior(FamilySync.metadataRecord(it.node), ws) else replacedNamePrior(it) }
        val size = plain.size.toULong()
        val modified = Instant.ofEpochMilli(plain.modified).toString()
        val madeVersion = IdField.VERSION.mint(ws)
        val madeObject = IdField.OBJECT.mint(ws)
        val versionId = madeVersion.id
        val objectId = madeObject.id
        val contentKey = randomBytes(32u)
        val contentNonce = randomBytes(16u)
        val photoValue = photoValue(photo, contentKey, ws, objectId)
        val thumbnailBytes = (thumbnail?.size ?: 0).toUInt()
        val nodeId: String
        val nodeKey: ByteArray
        // A new family node's key the ledger made: dropped if the server never takes the node.
        var madeKey: String? = null
        val nodeInput: JSONObject
        val metadata: NodeMetadata
        var landingName: LandingName? = null
        var owedPhoto: OwedPhoto? = null
        if (replacing != null) {
            nodeId = replacing.id
            // In a family folder the version goes under the ledger's writable key only, at the epoch it was opened at.
            nodeKey = if (family) writableKey(replacing) else nodes.key(replacing) ?: throw ApiError(500, "Node not opened")
            val expectedVersion = if (expected != null) expected.versionId else replacing.node.currentVersion?.id
            nodeInput = JSONObject().put("existing", true).put("id", nodeId).put("keyEpoch", replacing.node.keyEpoch.toLong())
                .put("expectedVersionId", expectedVersion ?: JSONObject.NULL)
            // Every new version is held to the folder it was written into (a save’s checked `held`, else the folder the file is in): a file
            // moved away since, at begin or before completion, publishes nothing (stale, or conflicted with no version). An
            // editor's save and an ordinary replacement send the same, so the server can't tell them apart.
            nodeInput.put("expectedParentId", held?.id ?: replacing.node.parentId ?: parentId)
            // And every new version names an editing session (docs/editing-design.md section 6): an editor's own, with the session's
            // version it amends, else a fresh one, so only an amend (a session's later save) says it is an edit.
            nodeInput.put("editSessionId", editSession?.id ?: java.util.UUID.randomUUID().toString())
                .put("amends", editSession?.amends ?: JSONObject.NULL)
            // A new version has a photo value of its own. A tool's has only that replaced (docs/editing-design.md section 3): a place
            // it took out of the photo is not to stay in the file's record.
            val now = replacing.metadata.copy(attributes = replacing.metadata.attributes.withPhoto(photoValue))
            metadata = if (result) replacing.metadata else now
            // A tool's lands with the version, in one step. Not for a document's later save in a session (`amends`): the session's
            // first took the old value out, no document's says a place, and one saved every few seconds would get a record each
            // time. A picture's or a video's says a new one at each save, and one the save before is still owed goes with this
            // one. None where it isn't this person's to say.
            if (result && (editSession?.amends == null || photo.kind == PhotoKind.PICTURE || photo.kind == PhotoKind.VIDEO || owedPhotos.to(ws, nodeId).isNotEmpty())
                && saysPhoto(replacing.node) != false) {
                val removed = takesOut(photo, replacing)
                landingName = try {
                    // Not over a record this key doesn't open, whose name would be lost.
                    if (!opens(inFull(replacing).node, nodeKey)) throw ApiError(409, "This item changed. Refresh and try again.", "stale")
                    LandingName(sealedName(replacing, now, nodeKey, family), now)
                } catch (error: Exception) {
                    // What the person took out of the photo would stay in the record: nothing is sent. Any other version goes
                    // without its record, which follows (`payOwedPhotos`).
                    error.rethrowIfCancelled()
                    if (removed) throw if (error is TrustUnavailable || error is Unreachable) com.hushos.app.data.transfers.SaveUnchecked() else error
                    null
                }
                // A server that leaves the record out is made good for as well, where something was taken out.
                if (removed || landingName == null) owedPhoto = OwedPhoto(ws, nodeId, versionId, photoValue, owedPhotos.clock())
            }
        } else {
            val parent = destination()
            if (parent.node.workspaceId != ws) throw ApiError(400, "Upload it within one drive.")
            if (!family) nodes.key(parent) ?: throw ApiError(500, "Open the containing folder first.")
            val stands = familyEpoch(ws)
            val epoch = unused?.ifFor(parent, stands) ?: newEpoch(ws, family)
            if (job.isNotEmpty()) refusedForRoom = { unusedNumbers.keep("upload:$job", com.hushos.app.data.transfers.UnusedNumbers.Number(parent, stands, epoch)) }
            val madeNode = IdField.NODE.mint(ws)
            nodeId = madeNode.id
            val made = newNodeKey(nodeId, parent, epoch, family)
            madeKey = nodeId.takeIf { family }
            nodeKey = made.first
            val wrapped = made.second
            metadata = newFileMetadata(name, mime, size, modified, attributes.withPhoto(photoValue))
            val sealed = metadataSeal(MetadataContext(ws, nodeId, 1uL), nodeKey, metadata)
            val signature = if (copy != null) signCopiedMetadata(ws, nodeId, NodeKind.FILE, sealed, copy) else signMetadata(ws, nodeId, NodeKind.FILE, 1uL, sealed)
            nodeInput = JSONObject().put("existing", false).putId(madeNode).put("parentId", parent.id).put("keyEpoch", epoch.toLong())
                .put("parentKeyEpoch", parent.node.keyEpoch.toLong()).put("keyEnvelope", base64urlEncode(wrapped)).put("metadataEnvelope", base64urlEncode(sealed))
                .put("metadataSignature", signature)
        }
        // Suite 3: the object is padded to a Padmé bucket, so its size says little about the file's; the core pads each chunk.
        val suite = contentSuite()
        val version = versionSeal(VersionContext(ws, nodeId, versionId, objectId), nodeKey, contentKey, size, thumbnailBytes)
        val content = Content(ws, objectId, suite, contentKey, contentNonce, size, thumbnailBytes)
        val layout = version.layout
        val versionSignature = if (copy != null) signCopiedVersion(ws, nodeId, versionId, objectId, suite, version.envelope, copy)
            else signVersion(ws, nodeId, versionId, objectId, suite, version.envelope)
        // A job's earlier reservation first: settled, or nothing new is reserved (the network's: the job runs again later).
        if (job.isNotEmpty()) {
            val earlier = Reservations.settleJob(context, job) { id, at -> api.abortUpload(id, at) }
            if (earlier != Reservations.Settle.CLEAR) madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            if (earlier == Reservations.Settle.PENDING) throw Unreachable()
            // It completed after all: the file is there, so this one is never sent again.
            if (earlier == Reservations.Settle.LANDED) throw Reservations.Landed()
        }
        // Every begin, a queued job's or not (a share's upload, Files writing a file back): only over a ledger that can be read.
        try {
            Reservations.requireReadable(context)
        } catch (error: Exception) {
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            throw error
        }
        val beganAt = Reservations.now()
        val begun = try {
            api.beginUpload(ws, JSONObject().put("node", nodeInput).putId(madeVersion).putId(madeObject)
            .put("contentKeyEnvelope", base64urlEncode(version.envelope)).put("contentNonce", base64urlEncode(contentNonce))
            .put("keyId", base64urlEncode(historyKeyId(nodeKey))).put("versionSignature", versionSignature)
            .put("contentSuite", suite.toInt()).put("chunkCount", layout.chunkCount.toLong()).put("ciphertextSize", layout.ciphertextSize.toString())
            // A move: the server deletes the source when this completes, in the same transaction (packages/db moveSourceAtBegin).
            .also { body -> moveOf?.let { body.put("moveOf", JSONObject().put("workspaceId", it.workspaceId).put("nodeId", it.nodeId).put("versionId", it.versionId)
                .also { of -> it.changeSeq?.let { seq -> of.put("changeSeq", seq) } }) } }
            .also { sendingIntoFamily(ws) })
        } catch (error: Exception) {
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            if (error is com.hushos.app.data.transfers.MakingRoom) refusedForRoom()
            throw error
        }
        try {
            Reservations.reserved(context, begun.uploadId, ws, job, beganAt, begun.expiresAt, ledgerGeneration)
        } catch (error: Exception) {
            // The ledger couldn't be written (a full disk): the reservation is held in memory and aborted at once. Settled, the
            // write's failure is the job's; not, the job is the network's and reserves nothing more in this process meanwhile.
            val settled = runCatching { abortReserved(begun.uploadId, ws) }.getOrDefault(false)
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            if (!settled) throw Unreachable()
            throw error
        }
        try {
            // A result's run writes these ids down first: if it can't, nothing is sent, the reservation is aborted now (the
            // network's to settle when that gets no answer), and it is marked idle below, so settleAll never skips it.
            try {
                onBegun(BegunIds(ws, begun.uploadId, nodeId, versionId))
            } catch (error: Exception) {
                runCatching { abortReserved(begun.uploadId, ws) }
                madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
                throw error
            }
            fun send() = uploadReserved(plain, photo.fingerprint, mime, ws, nodeId, versionId, nodeKey, metadata, landingName, owedPhoto, replacing, keptName, madeKey, begun, layout, content, thumbnail, thumbnailBytes, size, modified,
                family, job, moveOf != null, progress, result, onCompleting)
            // A queued new file of the own drive holds all it needs by now, so it is finished though the app locks meanwhile, and what
            // follows its landing (its row here) is the next vault's to read. A family's asks its family again, and a new version
            // signs its name again, for which the lock leaves no key: those are cut off, and begin again at the unlock.
            return if (job.isNotEmpty() && !family && replacing == null) api.calls.overALock(::send) else send()
        } finally {
            Reservations.idle(begun.uploadId)
        }
    }

    /*
     * The upload after its reservation is on record: parts, completion, the name of a new version. `fingerprint`: the hash its
     * record names, which the bytes sent must have (null: it names none).
     */
    private fun uploadReserved(plain: Plain, fingerprint: String?, mime: String?, ws: String, nodeId: String, versionId: String, nodeKey: ByteArray,
                               metadata: NodeMetadata, landingName: LandingName?, owedPhoto: OwedPhoto?, replacing: Opened?,
                               keptName: Integrity?, madeKey: String?, begun: UploadBegun, layout: com.hushos.core.ContentLayout, content: Content,
                               thumbnail: ByteArray?, thumbnailBytes: UInt, size: ULong, modified: String, family: Boolean, job: String,
                               moved: Boolean, progress: (Float) -> Unit, result: Boolean = false, onCompleting: (String) -> Unit = {}): Opened {
        val etags = try {
            sendParts(plain, fingerprint, ws, begun, layout, content, thumbnail, before = {}, progress = progress)
        } catch (error: Exception) {
            abortReserved(begun.uploadId, ws)
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            throw error
        }
        // Refused: aborted, so its reserved room is released now. Unknown: asked again, never aborted blind (UploadFinish).
        // A completion the final gate refuses here (a guard owed, the folder no longer writable, the session ended) was never
        // sent: a definite answer, so the upload is aborted and its room released, and a new node's ledger key goes.
        // Its completion goes out from here: what a save run's clean-up may then find landed. A run that stopped meanwhile
        // refuses it: nothing is completed, and the reservation and the note go.
        fun neverLands() { if (owedPhoto != null) owedPhotos.forget(ws, nodeId, setOf(owedPhoto.versionId)) }
        val owedBefore: Set<String>
        try {
            // What this version takes the place of once it lands, taken before it can.
            owedBefore = if (result && replacing != null) owedPhotos.to(ws, nodeId).map { it.versionId }.toSet() else emptySet()
            // On record before it can land, so an app that ends right after still pays it. Where the disk refuses the note, nothing
            // lands: the record would go on speaking of the bytes before, and nobody would know.
            owedPhoto?.let { owedPhotos.add(it.copy(upload = begun.uploadId)) }
            onCompleting(begun.uploadId)
        } catch (error: Exception) {
            neverLands()
            runCatching { abortReserved(begun.uploadId, ws) }
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            throw error
        }
        // Each send after the first is asked of the run again: one that stopped during a retry's pause sends nothing more (the
        // first send may have landed, so nothing is aborted blind either: UploadFinish throws such a refusal on).
        var sends = 0
        // Whether one went out at all, and one wasn't answered by the server itself: it may have landed, whatever a later one is told.
        var went = false
        var inDoubt = false
        var node = try {
            UploadFinish.complete({
                if (sends++ > 0) onCompleting(begun.uploadId)
                try {
                    refusedHere { api.completeUpload(begun.uploadId, ws, etags, landingName?.sent) }
                } catch (error: Exception) {
                    if (error !is UploadFinish.RefusedHere && error !is GuardLate) went = true
                    if (!UploadFinish.refused(error)) inDoubt = true
                    throw error
                }
            }, {
                val said = api.abortUpload(begun.uploadId, ws, afterTheEnd = true)
                Reservations.aborted(context, begun.uploadId, said)
                // Its note goes only where it can't land: nothing went out, the server says that it let go of the upload, or the server
                // itself refused each one and has no such upload. One that landed, is finishing or can't be asked about keeps it.
                if (!went || said == Reservations.Abort.RELEASED || !inDoubt && said == Reservations.Abort.GONE) neverLands()
                else if (!inDoubt && owedPhoto != null) owedPhotos.refused(begun.uploadId)
            },
                // A queued job and a move have a row that says they are on their way: they wait a manager's pause out.
                heldFor = if (job.isNotEmpty() || moved) UploadFinish.HELD_WAIT_MS else 0)
        } catch (refused: UploadFinish.RefusedHere) {
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            throw refused.cause!!
        } catch (late: GuardLate) {
            madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
            throw late
        } catch (conflict: ApiError) {
            // A key change reached the file or its folder while the parts went up: aborted (UploadFinish), sealed afresh
            // after the wait. Someone else's newer version of a replaced file stays the conflict it is.
            if (family && keyChangedWhileUploading(conflict, replacing)) {
                madeKey?.let { areaLedger.forgetNodeKey(ws, it) }
                throw KeyChangeConflict(conflict)
            }
            throw conflict
        } ?: throw ApiError(500, "Upload completed without a node")
        // Completed: the reservation became the file (a queued job's record its landed row). From here nothing sends the
        // file again: in a queued job, whatever fails after this point is Landed, never a reason to upload it again.
        Reservations.completed(context, begun.uploadId)
        // A move's completion deleted its source with it: whatever fails after it (its row not kept, the family let go of
        // meanwhile) is a move that happened, never one to report as failed.
        if (result) {
            // Another vault may have noted a newer version by now: only what this one took the place of is over, and its own note where it brought its record.
            if (node.workspaceId == ws && node.id == nodeId) owedPhotos.forget(ws, nodeId, if (landingName?.holds(node) == true) owedBefore + versionId else owedBefore)
            // A tool's result: whatever fails after its completion is a save that landed, never a race or a failure. It is
            // answered as landed, the node the completion named with the metadata it was sealed with (as iOS answers one it
            // can't file), so its run keeps it, counts it, and removes it with the rest when the run is stopping. Only a
            // completion naming another item than the one written is no answer to file (checkWritten): ResultLanded.
            return try {
                finishLanded(node, ws, nodeId, versionId, nodeKey, metadata, replacing, null, mime, size, modified, keepName = true, landingName = landingName)
            } catch (error: Exception) {
                if (node.workspaceId != ws || node.id != nodeId) throw ResultLanded(nodeId, error)
                Opened(node, (landingName?.takeIf { it.holds(node) }?.metadata ?: metadata).lean(folder = false, familyState.alike))
            }
        }
        if (job.isEmpty() && !moved) return finishLanded(node, ws, nodeId, versionId, nodeKey, metadata, replacing, keptName, mime, size, modified)
        try {
            return finishLanded(node, ws, nodeId, versionId, nodeKey, metadata, replacing, keptName, mime, size, modified)
        } catch (error: Exception) {
            throw Reservations.Landed(error)
        }
    }

    /*
     * Seals `plain` a part at a time and sends each, and answers how the store calls them, in order. `before`: asked before each
     * part is read, once it is and before it is sealed, and before each try to send it. It throws to stop. `fingerprint`: as `uploadReserved`'s.
     */
    internal fun sendParts(plain: Plain, fingerprint: String?, ws: String, begun: UploadBegun, layout: com.hushos.core.ContentLayout, content: Content,
                           thumbnail: ByteArray?, before: () -> Unit, progress: (Float) -> Unit = {}): JSONArray {
        val urls = HashMap<Int, String>()
        for (part in begun.parts) urls[part.partNumber] = part.url
        val etags = JSONArray()
        val size = content.plaintextSize
        HashingReader(plain.open()).use { raf ->
            for (index in 0uL until layout.chunkCount) {
                val partNumber = index.toInt() + 1
                if (!urls.containsKey(partNumber)) for (part in api.partUrls(begun.uploadId, ws, partNumber)) urls[part.partNumber] = part.url
                before()
                // The file's own bytes for this chunk (none in the padding past its end); the core adds the zeros.
                val plaintext = plain.chunk(raf, (index * layout.chunkBytes).toLong(), chunkLength(size, index).toInt())
                before()
                var sealed = chunkEncrypt(content, index, plaintext)
                if (index == layout.chunkCount - 1uL && thumbnail != null && content.thumbnailBytes > 0u) sealed += thumbnailEncrypt(content, thumbnail)
                val etag = sendPart(begun.uploadId, ws, partNumber, sealed, urls, before)
                etags.put(JSONObject().put("partNumber", partNumber).put("etag", etag))
                progress(Resumable.fraction(index + 1uL, layout.chunkCount, layout.chunkBytes.toLong(), size.toLong()))
            }
            if (fingerprint != null && raf.fingerprint() != fingerprint) throw SourceChanged()
        }
        return etags
    }

    /* A part the network dropped is sent again; an expired address is fetched fresh first. `before`: once more after that, for the server may have taken its time. */
    internal fun sendPart(uploadId: String, ws: String, partNumber: Int, sealed: ByteArray, urls: MutableMap<Int, String>, before: () -> Unit): String {
        fun fetch() { for (part in api.partUrls(uploadId, ws, partNumber)) urls[part.partNumber] = part.url }
        return Resumable.run(online = { Resumable.online(context) }, onExpired = { urls.remove(partNumber); fetch() }) {
            before()
            if (!urls.containsKey(partNumber)) { fetch(); before() }
            api.putPart(urls[partNumber] ?: throw ApiError(500, "No URL for part $partNumber"), sealed)
        }
    }

    /*
     * 409 `conflict` with `data.conflicted` from a completion (packages/drive/src/server.ts completeUpload over
     * packages/db/src/drive.ts finishCompleting): for a new file only a key epoch can have moved (its own, or its parent's);
     * for a new version, the key moved when the version the server holds is still the one replaced. Without the server's
     * `currentVersionId` (a repeated completion of an upload already conflicted) a new version can't be told apart: kept a
     * conflict.
     */
    private fun keyChangedWhileUploading(conflict: ApiError, replacing: Opened?): Boolean {
        val data = conflict.data ?: return false
        if (conflict.status != 409 || conflict.code != "conflict" || !data.optBoolean("conflicted")) return false
        if (replacing == null) return true
        if (!data.has("currentVersionId")) return false
        val current = if (data.isNull("currentVersionId")) null else data.getString("currentVersionId")
        return current == replacing.node.currentVersion?.id
    }

    /* What follows a landed completion: the node checked, a new version's name signed again, the row adopted. */
    private fun finishLanded(landed: NodeView, ws: String, nodeId: String, versionId: String, nodeKey: ByteArray, metadata: NodeMetadata, replacing: Opened?,
                             keptName: Integrity?, mime: String?, size: ULong, modified: String, keepName: Boolean = false,
                             landingName: LandingName? = null): Opened {
        var node = landed
        checkWritten(node, ws, nodeId)
        // Before anything after it that may fail: the version has landed.
        if (replacing != null) SavedHere.note(node)
        // A tool's new version under the record it brought. Otherwise the server left the one there: as this upload found it, or
        // changed by another device meanwhile, which is opened as it is served (its signature checked), never kept with the name
        // this upload began from.
        val brought = landingName?.takeIf { it.holds(node) }
        if (keepName && brought == null && replacing != null && node.metadataVersion != replacing.node.metadataVersion) {
            val served = if (isFamilyWorkspace(ws)) openListed(node) else open(node, replace = true)
            return served.also { SavedHere.note(it.node); foldersChanged(listOf(it.node.parentId)) }
        }
        var final = brought?.metadata ?: metadata
        var key = nodeKey
        if (replacing != null && !keepName) {
            // The name is signed again only while the family write still stands (its reply gate, before anything is sealed).
            synchronized(familyCopiesLock) { requireWriteStands(ws) }
            // A new version has a new size and date; the sealed metadata says so too, as the lists read it.
            final = metadata.copy(mime = mime ?: metadata.mime, size = size, modified = modified)
            // An answer that took its time (the first one lost) is the file as it is by then. Someone else named it, or put a newer
            // version there: theirs stays, and nothing is signed again.
            fun ours(row: NodeView) = row.currentVersion?.id == versionId && row.metadataVersion == replacing.node.metadataVersion
            // Or it has new keys: a name under the key from before would open for nobody, so it goes under the one the file has now.
            // The row's own key can't always be told: its folder has new keys too, not read yet, or it is in someone's share. Then
            // the upload's is still the file's only at the epoch it was held at, and only if it opens the name there is.
            val now = rowKey(node)
            val same = if (now != null) now.contentEquals(nodeKey) else !isFamilyWorkspace(ws) && node.keyEpoch == replacing.node.keyEpoch && opens(node, nodeKey)
            if (!ours(node) || !same) {
                // From its folder, as the server lists it now: the file's key opens under that one's. The folder of a file shared on
                // its own isn't this account's to list. The version has landed either way, so the row held answers for it then, and
                // the name stays as it is.
                try { list(node.parentId ?: ws, ws, fresh = true) } catch (error: Exception) { error.rethrowIfCancelled(); if (closed) throw error }
                val served = nodes.row(ws, nodeId) ?: return Opened(node, final.lean(folder = false, familyState.alike))
                if (!ours(served.node)) return served.also { SavedHere.note(it.node); foldersChanged(listOf(it.node.parentId)) }
                node = served.wholeOrNull() ?: served.node
                key = if (isFamilyWorkspace(ws)) writableKey(served) else nodes.key(served) ?: throw ApiError(500, "Node not opened")
            }
            val next = node.metadataVersion + 1uL
            val sealed = metadataSeal(MetadataContext(ws, nodeId, next), key, final)
            // The rename's answer carries no version (packages/db renameNode returns the node's own columns): the version
            // the completion landed is kept on the row.
            val completed = node.currentVersion
            node = api.rename(nodeId, ws, node.metadataVersion, node.keyEpoch, base64urlEncode(sealed), signMetadata(ws, nodeId, NodeKind.FILE, next, sealed, keptName),
                changeSeq = seen(node, key))
            if (node.currentVersion == null) node = node.copy(currentVersion = completed)
        }
        // Told once it has landed, wherever it was started from (the app, a transfer job, Files writing a file back).
        return adoptWritten(node, key, final, ws, nodeId).also {
            if (replacing != null) SavedHere.note(it.node)
            foldersChanged(listOf(it.node.parentId))
        }
    }

    /*
     * The row of `asked`'s file to read it by (SavedHere): itself, or this vault's, which has a version it saved at once, or
     * the one the server has now. A look that fails throws: the row from before a save is never read.
     */
    fun asSaved(asked: Opened): Opened {
        if (!SavedHere.maybeBehind(asked.node)) return asked
        item(asked.node.workspaceId, asked.id)?.takeIf { !SavedHere.maybeBehind(it.node) }?.let { return it }
        val ws = asked.node.workspaceId
        val changed = ReplacedSince()
        // The server's own answer: a listing here may come from the catalogue, which is as far behind.
        val served = servedNode(asked.node.parentId ?: throw changed, ws, asked.id) ?: throw NotFound("This item no longer exists.")
        val now = if (isFamilyWorkspace(ws)) openListed(served) else open(served, replace = true)
        if (SavedHere.behind(now.node)) throw changed
        // Somebody else's since, or an earlier version restored: what its lists will show.
        SavedHere.note(now.node)
        return now
    }

    // Last of all, once everything `letGo` touches is made: the session may end at any moment, and tells this vault from here on.
    init { familyState.joined(this) }
}

/*
 * What each file was last given from this app, by any of its vaults (the screens', the upload worker's). The lists show a
 * version saved here only once they are read again: a row from before it would hand out what the save took away, a photo
 * with its location right after that was removed. Nothing of it outlives the session.
 */
object SavedHere {
    private val saved = ConcurrentHashMap<Pair<String, String>, NodeView>()
    private fun of(row: NodeView) = saved[row.workspaceId.lowercase() to row.id]

    fun note(row: NodeView) {
        // Never back: an answer read before a later save may arrive after it.
        if (row.currentVersion != null) saved.merge(row.workspaceId.lowercase() to row.id, row) { held, new -> if (new.olderThan(held)) held else new }
    }

    fun forget() = saved.clear()

    /* Surely from before the last save here. */
    fun behind(row: NodeView): Boolean = of(row)?.let { row.currentVersion?.id != it.currentVersion?.id && row.olderThan(it) } == true

    /* The same, or not to be told: a received share's rows carry no change order. */
    fun maybeBehind(row: NodeView): Boolean = of(row)?.let { row.currentVersion?.id != it.currentVersion?.id && !it.olderThan(row) } == true
}

/*
 * A chunk's plaintext: the file's own bytes, none in the padding past its end. A stream is read even for none: its
 * zero-length read is where it says the end checked out (finish) or that it failed, so an empty stream, or one
 * abandoned at its end, is never published as a whole file.
 */
internal fun Plain.chunk(reader: Plain.Reader, offset: Long, length: Int): ByteArray {
    val plaintext = ByteArray(length)
    if (length > 0 || this is Plain.Streamed) reader.read(offset, plaintext)
    return plaintext
}

/*
 * Where an upload's bytes are read from: a file on disk, a result held in memory (the save path, SaveRuns.kt), or an
 * extracted file too large to hold, streamed as it is inflated (EntryStream). The last two never touch the disk as plaintext.
 */
internal sealed interface Plain {
    val size: Long
    val modified: Long
    fun open(): Reader

    interface Reader : java.io.Closeable {
        /* Fills `into` from `offset`; the bytes must be there. */
        fun read(offset: Long, into: ByteArray)
    }

    class OnDisk(val file: File) : Plain {
        override val size get() = file.length()
        override val modified get() = file.lastModified()
        override fun open(): Reader = object : Reader {
            private val raf = RandomAccessFile(file, "r")
            override fun read(offset: Long, into: ByteArray) { raf.seek(offset); raf.readFully(into) }
            override fun close() = raf.close()
        }
    }

    /* Read once, in order, as the core inflates it: never held whole. */
    class Streamed(private val stream: com.hushos.app.data.transfers.EntryStream, override val modified: Long) : Plain {
        override val size get() = stream.size
        override fun open(): Reader = object : Reader {
            override fun read(offset: Long, into: ByteArray) = stream.read(offset, into)
            override fun close() {}
        }
    }

    /* Read where it lies, by whatever can: a video of the phone's library that is too large to be copied first. */
    class Elsewhere(override val size: Long, override val modified: Long, private val reader: () -> Reader) : Plain {
        override fun open() = reader()
    }

    /*
     * A copy whose name is gone from the disk (docs/photos-design.md 3.8), taken from `file`, which nobody writes to any more: only
     * who holds this can read it, and its bytes are gone as it is closed, also where Android stops the app. Readers don't close it.
     */
    class Nameless(file: File) : Plain, java.io.Closeable {
        private val raf = RandomAccessFile(file, "r")
        override val size = raf.length()
        override val modified = file.lastModified()
        init { if (!file.delete()) { raf.close(); throw java.io.IOException("A copy couldn’t be taken from the disk.") } }
        override fun open(): Reader = object : Reader {
            override fun read(offset: Long, into: ByteArray) {
                val piece = java.nio.ByteBuffer.wrap(into)
                // By its place, so that no reader moves another's.
                while (piece.hasRemaining()) if (raf.channel.read(piece, offset + piece.position()) < 0) throw java.io.EOFException("Past the end of the copy.")
            }
            override fun close() {}
        }
        override fun close() = raf.close()
    }

    class InMemory(val bytes: ByteArray, override val modified: Long) : Plain {
        override val size get() = bytes.size.toLong()
        override fun open(): Reader = object : Reader {
            override fun read(offset: Long, into: ByteArray) {
                if (offset < 0 || offset + into.size > bytes.size) throw java.io.EOFException("Past the end of the result.")
                System.arraycopy(bytes, offset.toInt(), into, 0, into.size)
            }
            override fun close() {}
        }
    }
}

/* A new version found someone else's version current (or its file gone): nothing was published (Save on top, Save as a copy, Open theirs). */
class SaveStale(val currentVersionId: String?) : Exception("Someone saved a newer version, so this one wasn’t saved.")

/* An upload refused only because a key change reached its file or folder while it went up: looked up again and sealed afresh. */
class SaveRekeyed : Exception("This file’s keys changed while it was saving.")

/*
 * An editor's save in an editing session (docs/editing-design.md section 3): the session's random id, and the session's own
 * version this save amends (null: a new version). The server takes an amend only while that version is current, this
 * account's, made in this session within the hour.
 */
data class EditSessionSave(val id: String, val amends: String?)

/*
 * A begin's amend refused for the amend alone (409 `stale` with `amendRefused`): the editing session's version is still
 * current but no longer takes an amend (past the hour). The save run saves a new version in the same session instead.
 */
class AmendRefused : Exception("This editing session’s version can no longer be amended.")

/*
 * A tool's result whose completion named another item than the one written: it may have landed, but there is nothing here
 * to file. Its run stops and cleans up from its row (a new file removed, a new version kept by its abort's answer).
 */
class ResultLanded(val nodeId: String, cause: Throwable) : Exception("Saved. It will show once the folder refreshes.", cause)

/*
 * A file a move upload names in another of this person's workspaces (begin's `moveOf`): the server deletes it in the
 * transaction that completes the upload, at the version read, or fails the move `stale` and keeps it. `changeSeq`: the
 * file's change number as it was listed, so one renamed or moved since (its version the same) stays too; a server that
 * doesn't know the field ignores it.
 */
data class MoveOf(val workspaceId: String, val nodeId: String, val versionId: String, val changeSeq: Int? = null)

/* An upload refused for room in a folder someone shared with this person, in the words file tools use there. */
class SharedFolderFull : Refused("Not enough room", com.hushos.app.data.transfers.SaveRuns.SHARED_FULL)

/* What a move that didn't happen is titled, and why it didn't when it would cross into or out of someone's share. */
const val MOVE_REFUSED_TITLE = "Nothing was moved"
const val SHARE_MOVE_REFUSED = "Items can’t move into or out of a shared folder. Copy them instead."

/* Said when the server failed a move `stale`: the file changed after it was read, and stayed where it was. */
fun movedMeanwhile(name: String) = "“$name” changed while it was being moved, so it stayed where it was."

/* All that stayed of a move is what came after it began: none of it goes, however often the rest is tried. */
internal class AddedSince(message: String) : Refused(MOVE_REFUSED_TITLE, message)

/* Said of what came into a folder after its move was first tried, as the rest of it goes on. */
fun addedMeanwhile(name: String) = "“$name” was added after the move began, so it stayed where it was."

/* Said when a moved folder stayed because something in it didn't move (a file that failed, or one added meanwhile). */
fun folderStayed(name: String, count: Int) =
    if (count == 1) "1 item couldn’t move, so “$name” stayed where it was."
    else "$count items couldn’t move, so “$name” stayed where it was."

/* A folder copied without what in it doesn't open here: the rest is copied, and this is said rather than a finished copy. */
class CopiedInPart(name: String, count: Int) : Refused(
    "Not everything was copied",
    if (count == 1) "One item in “$name” couldn’t be copied. Everything else was."
    else "$count items in “$name” couldn’t be copied. Everything else was.",
)

/* A download whose session ended while it ran: nothing more of it is written. */
open class SessionEnded(words: String = "You signed out.") : java.io.IOException(words)

/*
 * What a screen reads of what this phone holds, as it is drawn: null once the session is over, as with no vault at all. The
 * model leaves such a vault by itself (`Vault.whenEnded`). Only for what is shown: whoever writes, keeps or deletes by the answer
 * takes the error.
 */
inline fun <T> Vault.drawn(read: (Vault) -> T): T? = try { read(this) } catch (_: SessionEnded) { null }

/* A folder's row that didn't open as listed, in a strict listing (Vault.listChildren). */
class ChildUnreadable : Exception("An item in this folder can’t be read here.")

/* A strict listing (Compress) that files a row under another folder or workspace: nothing of it is opened or kept. */
class ListingMismatch : Exception("HushOS was sent the wrong list for this folder.")

/*
 * The change numbers this account's own shares and links took an item through here: `to` is the item as it was at `from`,
 * shared. A sheet keeps the row it was opened on, so its next share or link names `to`. Anything else that changes the item
 * gives it a number outside these.
 */
internal class OwnGrants {
    private val moved = ConcurrentHashMap<String, Pair<Int, Int>>()
    private fun key(node: NodeView) = node.workspaceId.lowercase() + "|" + node.id.lowercase()

    fun seq(node: NodeView): Int? {
        val seq = node.changeSeq ?: return null
        return moved[key(node)]?.takeIf { (from, to) -> seq in from until to }?.second ?: seq
    }

    fun note(node: NodeView, named: Int?, to: Int?) {
        if (named == null || to == null) return
        moved.compute(key(node)) { _, own -> (own?.takeIf { it.second == named }?.first ?: named) to to }
    }
}
