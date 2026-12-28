package com.hushos.app.data.vault

import com.hushos.client.Standing
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.IdField
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.ScopedId
import com.hushos.app.data.drive.TakenInAnswer
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.WaitingPage
import com.hushos.app.data.drive.areaNow
import com.hushos.app.data.drive.deleteWaiting
import com.hushos.app.data.drive.heldNode
import com.hushos.app.data.drive.pullForWrite
import com.hushos.app.data.drive.putId
import com.hushos.app.data.drive.stands
import com.hushos.app.data.drive.takeIn
import com.hushos.app.data.drive.waits
import com.hushos.app.data.drive.waitingFiles
import com.hushos.app.data.families.unanswered
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.trust.Prior
import com.hushos.core.BackupPlace
import com.hushos.core.Content
import com.hushos.core.ContentKey
import com.hushos.core.CoreException
import com.hushos.core.DropDetails
import com.hushos.core.MetadataContext
import com.hushos.core.MyAddLink
import com.hushos.core.NewId
import com.hushos.core.NodeKind
import com.hushos.core.NodeMetadata
import com.hushos.core.OpenedSentFile
import com.hushos.core.SentFile
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.checkName
import com.hushos.core.chunkDecrypt
import com.hushos.core.chunkRange
import com.hushos.core.contentSuite
import com.hushos.core.metadataSeal
import com.hushos.core.photoAttribute
import com.hushos.core.photoUnread
import com.hushos.core.sentFilesOpen
import com.hushos.core.shownName
import com.hushos.core.uploadAudienceDigest
import com.hushos.core.versionReseal
import org.json.JSONObject

/*
 * Taking in what came through this account's links (docs/editable-links-design.md 3): what waits, opened with each link's
 * keys, the proof of its sizes, and the files made of it. The rounds and what the person is asked are data/drive/TakingIn.kt.
 */

/* A file that waits: what its sender says of it, or why it can't be added. Nobody has checked any of it. */
data class WaitingFile internal constructor(internal val file: WaitingPage.File, val workspaceId: String, val opened: Opened) {
    sealed interface Opened {
        /* `node` and `version`: the ids it has in the drive, the same on every device that takes it in. */
        data class Said(val details: DropDetails, internal val content: ContentKey, internal val node: NewId, internal val version: NewId) : Opened { val size get() = content.plaintextSize.toLong() }
        /* The link's keys don't open on this phone, which says nothing of the file. */
        data object Link : Opened
        data object Damaged : Opened
    }

    /* Its object's id is unique among all the drives. */
    val id: String get() = file.objectId.lowercase()
    val said: Opened.Said? get() = opened as? Opened.Said
}

/* A file a link brought, as its record says it: `name` is what its sender typed, and proves nothing. */
data class SentBy(val name: String?, /* Nobody sent this one: a tool made it from one somebody sent. */ val made: Boolean = false) {
    /* Whom Info names: who added it, or where what it was made from is from. */
    val words: String get() = name?.let { it + BY_LINK } ?: if (made) "A link" else "Someone with the link"
    /* The same on a line of its own, where nothing else says which of the two it is. */
    val line: String get() = if (made) "From ${if (name == null) "a link" else words}" else words

    companion object {
        /* What says that nobody checked the name: never cut off (SentLine). */
        const val BY_LINK = ", by link"
        internal const val LINK = "sent-link"
        internal const val NAME = "sent-name"
        internal const val MADE = "sent-made"

        /* Whoever may change the file could have written anything there. */
        fun of(attributes: Map<String, String>): SentBy? =
            if (attributes[LINK].isNullOrEmpty()) null else typed(attributes[NAME], attributes[MADE] != null)
        fun typed(name: String?, made: Boolean = false) = SentBy(name?.let(::shownName), made)

        /* What a file made from this one says of the link too, as it is written; empty where it came through none. */
        fun carried(attributes: Map<String, String>): Map<String, String> =
            if (attributes[LINK].isNullOrEmpty()) emptyMap() else attributes.filterKeys { it == LINK || it == NAME }
    }
}

val Opened.sentBy: SentBy? get() = SentBy.of(metadata.attributes)
/* Whose drive it is in may report one while what it holds is what was sent, as the server has it. */
val Opened.mayReportSent: Boolean get() = !isFolder && node.currentVersion?.byLink == true

/*
 * How many files wait for one link, for what is said before something goes that takes them with it. `path`: its folder and
 * those above it, and `trashed` as many of them as are in the Trash.
 */
data class WaitingCount(val workspaceId: String, val nodeId: String, val path: List<String>, val trashed: List<String>, val files: Int) {
    /* Whether its link is on this folder or one inside it. */
    fun isIn(folder: NodeView): Boolean = workspaceId == folder.workspaceId.lowercase() && folder.id.lowercase() in path
}

/* What the server was asked to take in and never said what came of: sent again as it was, until it says. */
internal class TakenAsk(val input: JSONObject, val workspaceId: String, val folderId: String, val nodeId: String, val nodeKey: ByteArray, val keyEnvelope: String, val metadata: NodeMetadata)

/* A folder as the server has it now, for files to go in. `opens`: whether it and everything above it open here. */
class FolderForSent(val folder: NodeView, val opens: Boolean, val names: List<String>)

sealed interface TakenIn {
    /* A file of the folder now, or one of the drive already, wherever it is; or gone, taken in or deleted by another device. */
    data class Done(val added: Boolean) : TakenIn
    data class Refused(val code: String) : TakenIn
    /* This phone couldn't make a file of it, where it could of others beside it. */
    data object Unsealed : TakenIn
}

private const val CHANGED = "This changed meanwhile. Try again."
private fun changed() = ApiError(409, CHANGED, "stale")

// What waits.

/* A page of it, each file opened with its link's keys. */
internal fun Vault.waitingFiles(after: String?): Pair<WaitingPage, List<WaitingFile>> {
    val page = api.waitingFiles(after)
    if (page.files.isEmpty()) return page to emptyList()
    val key = linksKey(create = false)
    val found = HashMap<String, WaitingFile>()
    for (link in page.links) {
        val mine = MyAddLink(api.session.userId, link.workspaceId.lowercase(), link.nodeId.lowercase(), link.id.lowercase(), link.generation, link.record)
        val files = page.files.filter { it.linkId == link.id }
        // A size that isn't a number is no size: 0 matches no object, so the core says damaged.
        val sent = files.map { SentFile(it.id.lowercase(), it.objectId.lowercase(), it.keyEnvelope, it.body, it.contentSuite, it.chunkCount, it.ciphertextSize.toULongOrNull() ?: 0uL) }
        val opened = try { sentFilesOpen(mine, key, sent) } catch (_: CoreException) { null }
        files.forEachIndexed { index, file ->
            found[file.objectId] = WaitingFile(file, link.workspaceId.lowercase(), when (val one = opened?.get(index)) {
                is OpenedSentFile.Opened -> WaitingFile.Opened.Said(one.details, one.content, one.node, one.version)
                is OpenedSentFile.Damaged -> WaitingFile.Opened.Damaged
                null -> WaitingFile.Opened.Link
            })
        }
    }
    return page to page.files.mapNotNull { found[it.objectId] }
}

/* How many wait for each of this account's links, none opened; none where the server has no such links. */
fun Vault.waitingCounts(): List<WaitingCount> {
    if (!addLinksOffered()) return emptyList()
    val counts = LinkedHashMap<String, WaitingCount>()
    var after: String? = null
    do {
        val page = api.waitingFiles(after)
        for (link in page.links) counts.getOrPut(link.id) {
            WaitingCount(link.workspaceId.lowercase(), link.nodeId.lowercase(), link.path.map { it.lowercase() }, link.trashed.map { it.lowercase() }, 0)
        }
        for (file in page.files) counts[file.linkId]?.let { counts[file.linkId] = it.copy(files = it.files + 1) }
        after = page.after
    } while (after != null)
    return counts.values.toList()
}

/*
 * Reads the last chunk of a file that waits, which proves the sizes its sender gave: without it the file isn't taken in.
 * False for a damaged one; thrown where it couldn't be told.
 */
internal fun Vault.proveWaiting(file: WaitingFile): Boolean {
    val said = file.said ?: return false
    if (file.file.chunkCount == 0uL) return false
    if (file.id in sentProven) return true
    val nonce = try { base64urlDecode(file.file.contentNonce) } catch (_: CoreException) { return false }
    val content = Content(file.workspaceId, file.id, contentSuite(), said.content.key, nonce, said.content.plaintextSize, said.content.thumbnailBytes)
    val last = file.file.chunkCount - 1uL
    val sealed = api.range(file.file.url, chunkRange(content.suite, content.plaintextSize, content.thumbnailBytes, last))
    try { chunkDecrypt(content, last, sealed) } catch (_: CoreException) { return false }
    sentProven.add(file.id)
    return true
}

// Where it goes.

internal fun Vault.folderForSent(folderId: String, workspaceId: String): FolderForSent {
    val page = api.children(folderId, workspaceId, null)
    if (!page.folder.workspaceId.equals(workspaceId, ignoreCase = true) || !page.folder.id.equals(folderId, ignoreCase = true)) throw ApiError(502, "HushOS answered with a different folder.")
    val ws = page.folder.workspaceId
    val shut = FolderForSent(page.folder, opens = false, names = emptyList())
    try { openFolder(page, ws) } catch (_: ItemUnreadable) { return shut }
    if ((page.ancestors + page.folder).any { item(ws, it.id) == null }) return shut
    // One whose name doesn't open here still has it: the server can't tell, and neither can this phone, that it is free.
    return FolderForSent(page.folder, opens = true, names = list(page.folder.id, ws, fresh = true).rows.map { it.name })
}

/* Everyone who can open what lands in it, by the server and by this account's own list. */
internal fun Vault.openersOfSent(folder: NodeView): List<BackupOpener> {
    val place = BackupPlace(folder.workspaceId.lowercase(), folder.id.lowercase())
    return backup.folderSharing(BackupSpot(place)).openers(place.folder, byServer = true)
}

/*
 * Whether this phone may add to that drive now: what was taken in before is known only once its copy of the drive is whole,
 * and a family's folder has to be open and changeable here.
 */
internal fun Vault.takesSent(workspaceId: String): Boolean {
    val id = workspaceId.lowercase()
    if (isFamilyWorkspace(id)) return !heldUnderOwedGuard(id) && runCatching { areaLedger.requireWritable(id) }.isSuccess && areaIndexes[id]?.let(::stands) == true
    val own = ownWorkspaceId ?: return false
    return id == own.lowercase() && workspaceConfirmed && catalogueState == CatalogueState.READY && cataloguePulled &&
        mirror.state(own).let { it.generation == catalogueGeneration && !it.refilling }
}

/* The objects that are some item's current version in a drive, the Trash included, by this phone's own copy read to its head. */
private fun Vault.filed(workspaceId: String): Set<String> {
    val id = workspaceId.lowercase()
    val index = familyOf(id)?.let { areaNow(id, it) }
    if (index == null) pullForWrite() ?: throw Unreachable()
    if (!takesSent(id)) throw changed()
    // What the copy holds and isn't opened here, or was dropped to be read again.
    val unheld = if (index != null) {
        val ids = Standing.entries.flatMap { index.feed.all(it) }.filter { item(id, it) == null || waits(index, it) }
        val kept = familyMirror.bodies(index.workspaceId, ids)
        // One with no body is a folder deleted for good, held for what is still inside it.
        ids.filter { it in kept || index.feed.place(it)?.standing != Standing.GONE }.map { NodeView.from(JSONObject((kept[it] ?: throw changed()).second)) }
    } else {
        val own = this.workspaceId
        mirror.rowsWith(own, catalogueHeldBack + catalogueChildren.values.flatten().filter { heldNode(own, it) == null })
    }
    val rows = nodes.rowsIn(id).map { it.node } + nodes.unreadIn(id) + unheld
    return rows.mapNotNullTo(HashSet()) { it.currentVersion?.objectId?.lowercase() }
}

// Taking in.

/*
 * Makes files of `folder` out of proven ones, in the drive their link is in, up to a page of them. `audience` says who can
 * open the folder, as the person knows it: where somebody else can, that file is refused. One whose object the drive has is
 * left alone, whatever the server lists. One whose answer was lost goes again as it was, whatever name is asked for now. Sent
 * to another folder since, and not in the drive, it is asked for anew: the server makes one file of it, whichever request comes
 * first, and never puts it where it was sent before.
 * `beforeSend` throws to send nothing, asked as the request leaves. Answers in the order given.
 */
internal fun Vault.takeIn(files: List<Pair<WaitingFile, String>>, folder: NodeView, audience: List<String>, beforeSend: () -> Unit): List<TakenIn> = writing {
    val ws = folder.workspaceId.lowercase()
    val family = familyTarget(ws)
    val filed = filed(ws)
    sentAsked.keys.removeAll(filed)
    for ((file) in files) sentAsked[file.id]?.takeIf { it.workspaceId == ws && it.folderId != folder.id.lowercase() }?.let { elsewhere ->
        sentAsked.remove(file.id)
        if (family) areaLedger.forgetNodeKey(ws, elsewhere.nodeId)
    }
    val asks = HashMap<String, TakenAsk>()
    for ((file) in files) sentAsked[file.id]?.takeIf { it.workspaceId == ws }?.let { asks[file.id] = it }
    val landed = HashSet<String>()
    try {
        val fresh = files.filter { it.first.id !in filed && it.first.id !in asks }
        if (fresh.isNotEmpty()) {
            val parent = item(folder.workspaceId, folder.id)?.takeIf { it.node.keyEpoch == folder.keyEpoch } ?: throw changed()
            val own = !family && ws == this.workspaceId.lowercase()
            val from = if (own) null else api.allocateEpochs(ws, fresh.size)
            val digest = uploadAudienceDigest(audience)
            var failure: Exception? = null
            fresh.forEachIndexed { at, (file, name) ->
                try {
                    asks[file.id] = sealSent(file, name, parent, from?.plus(at.toULong()) ?: Vault.OWN_DRIVE_EPOCH, family, digest)
                } catch (error: Exception) {
                    error.rethrowIfCancelled()
                    if (error is NotAuthenticated || error is SessionEnded) throw error
                    failure = error
                }
            }
            // None can: that is no file's doing.
            failure?.let { if (asks.isEmpty()) throw it }
        }
        val sending = files.map { it.first.id }.filter { it in asks }
        val answers = HashMap<String, TakenInAnswer>()
        if (sending.isNotEmpty()) {
            try {
                val results = api.takeIn(sending.map { asks.getValue(it).input }, ws, beforeSend)
                if (results.size != sending.size) throw Unreachable()
                sending.zip(results).toMap(answers)
            } catch (error: Exception) {
                // Of these it isn't known what came. Refused outright, nothing did, but of one sent before it may have.
                if (unanswered(error)) holding { for (id in sending) sentAsked[id] = asks.getValue(id) }
                throw error
            }
        }
        files.map { (file) ->
            if (file.id in filed) return@map TakenIn.Done(added = false)
            val ask = asks[file.id]
            val answer = answers[file.id]
            if (ask == null || answer == null) return@map TakenIn.Unsealed
            sentAsked.remove(file.id)
            when (answer.status) {
                "taken" -> {
                    // Made here: under the same id another device may have been first, with a key of its own.
                    if (answer.node == null || !answer.node.id.equals(ask.nodeId, ignoreCase = true) || answer.node.keyEnvelope != ask.keyEnvelope) return@map TakenIn.Done(added = false)
                    if (runCatching { adoptWritten(answer.node, ask.nodeKey, ask.metadata, folder.workspaceId, ask.nodeId) }.isSuccess) landed.add(file.id)
                    TakenIn.Done(added = true)
                }
                "refused" -> TakenIn.Refused(answer.code.orEmpty())
                else -> TakenIn.Done(added = false)
            }
        }.also { if (landed.isNotEmpty()) foldersChanged(listOf(folder.id)) }
    } finally {
        // A family key made for one the server never took goes from the ledger again.
        if (family) for ((id, ask) in asks) if (id !in landed && sentAsked[id] == null) areaLedger.forgetNodeKey(ws, ask.nodeId)
    }
}

private fun Vault.sealSent(file: WaitingFile, name: String, parent: Opened, keyEpoch: ULong, family: Boolean, audience: String): TakenAsk {
    val said = file.said?.takeIf { file.id in sentProven } ?: throw ApiError(500, "This file can’t be added yet. Try again.")
    val ws = file.workspaceId
    if (!ws.equals(parent.node.workspaceId, ignoreCase = true)) throw ApiError(400, "This file belongs to another drive.")
    val made = ScopedId(IdField.NODE, said.node.id, said.node.seed)
    val version = ScopedId(IdField.VERSION, said.version.id, said.version.seed)
    val (key, wrapped) = newNodeKey(made.id, parent, keyEpoch, family)
    try {
        // Its own date isn't read: nothing of what a stranger sent is parsed here.
        val photo = photoUnread(name, said.details.mime).copy(fingerprint = null)
        val attributes = buildMap {
            put(SentBy.LINK, file.file.linkId.lowercase())
            said.details.from?.let { put(SentBy.NAME, it) }
            put(photoAttribute(), photoValue(photo, said.content.key, ws, file.id))
        }
        val metadata = NodeMetadata(checkName(name), said.details.mime, said.content.plaintextSize, said.details.modified, attributes)
        val sealed = metadataSeal(MetadataContext(ws, made.id, 1uL), key, metadata)
        val suite = contentSuite()
        val content = versionReseal(VersionContext(ws, made.id, version.id, file.id), suite, key, said.content)
        // Signed as saved from a link, so that nobody reads them as this person's own writing.
        val node = JSONObject().putId(made).put("parentId", parent.id).put("parentKeyEpoch", parent.node.keyEpoch.toLong()).put("keyEpoch", keyEpoch.toLong())
            .put("keyEnvelope", base64urlEncode(wrapped)).put("metadataEnvelope", base64urlEncode(sealed))
            .put("metadataSignature", signCopiedMetadata(ws, made.id, NodeKind.FILE, sealed, Prior.FROM_LINK))
        val input = JSONObject().put("linkId", file.file.linkId).put("id", file.file.id).put("audience", audience).put("node", node).putId(version)
            .put("contentKeyEnvelope", base64urlEncode(content)).put("versionSignature", signCopiedVersion(ws, made.id, version.id, file.id, suite, content, Prior.FROM_LINK))
        return TakenAsk(input, ws, parent.id.lowercase(), made.id, key, base64urlEncode(wrapped), metadata)
    } catch (error: Exception) {
        if (family) areaLedger.forgetNodeKey(ws, made.id)
        throw error
    }
}

/* Deletes one that waits, for good. */
internal fun Vault.deleteWaiting(file: WaitingFile, beforeSend: () -> Unit) {
    writing {
        familyTarget(file.workspaceId)
        api.deleteWaiting(file.file.id, file.file.linkId, file.workspaceId, beforeSend)
    }
    sentAsked.remove(file.id)
}
