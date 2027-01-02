package com.hushos.app.data.vault

import com.hushos.app.data.drive.whole
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveRefused
import com.hushos.app.data.drive.ENVELOPE_SUITE
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.LinkKdf
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.trust.AccountChanged
import com.hushos.app.data.trust.Contact
import com.hushos.app.data.trust.ContactProblem
import com.hushos.app.data.trust.ServedIdentity
import com.hushos.app.data.trust.Settings
import com.hushos.app.data.trust.ShareSeals
import com.hushos.app.data.trust.SharingLedger
import com.hushos.app.data.trust.SharingRefused
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.app.data.trust.metadataVerdict
import com.hushos.app.data.trust.trustGrantee
import com.hushos.app.data.trust.unjudgedPrior
import com.hushos.app.data.trust.versionVerdict
import com.hushos.core.CarriedParts
import com.hushos.core.CoreException
import com.hushos.core.Integrity
import com.hushos.core.KeptKeys
import com.hushos.core.LinkContext
import com.hushos.core.MetadataContext
import com.hushos.core.NodeKind
import com.hushos.core.NodeKeyContext
import com.hushos.core.PutBackName
import com.hushos.core.ShareContext
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.linkSeal
import com.hushos.core.linkSecretOpen
import com.hushos.core.linkSecretSeal
import com.hushos.core.metadataWordsOpen
import com.hushos.core.metadataWordsSeal
import com.hushos.core.nodeOpen
import com.hushos.core.nodeWrap
import com.hushos.core.randomBytes
import com.hushos.core.shareSealTo
import com.hushos.core.versionRekey
import org.json.JSONArray
import org.json.JSONObject

/* A node the rotation still has to visit, with everything sealed under its key. */
data class RotationWorkNode(
    val node: NodeView,
    /* The versions whose records get the item's new key. */
    val versions: List<JSONObject>,
    val shares: List<JSONObject>,
    val links: List<JSONObject>,
    /* The name record a member's batch replaced in this change, as it was. */
    val nameBefore: JSONObject? = null,
    /* A file's past keys, in a change that carries them, and the earlier versions the server can't say the key of (PastKeys.kt). */
    val past: JSONObject? = null,
    val unnamed: List<JSONObject> = emptyList(),
) {
    /*
     * Its name or a version is marked as one nothing opened: no key is tried on those (kept-cases.md, rule 9), and they go along
     * as they are where the item's key opens.
     */
    val marked get() = node.metadataUnopened || versions.any { it.optBoolean("unopened") }
}

data class RotationWork(val targetEpoch: ULong, val nodes: List<RotationWorkNode>, val nextCursor: String?, val done: Boolean)

private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

/* A share or link of My files whose end went out and got no definite answer: it may have landed. Its key change is owed. */
class StopUnanswered(cause: Exception) : Exception(cause.message, cause)

class RotationStuck : Exception("The rotation could not finish. Try again.")

/* Everything else has its new keys: what is left the server takes only from a newer version of the app. */
class RotationOutdated : Exception(com.hushos.app.data.families.WALK_OUTDATED)

/*
 * How many nodes a rotation re-sealed, and the people it left out with why, to be said rather than dropped quietly. `aside`: the
 * item itself was set aside: nothing opens it, and it has no new keys.
 */
data class RotationResult(val done: Int, val skipped: List<String>, val aside: Boolean = false)

/* A share row the rotation re-seals, to the grantee's pinned X25519 key and their checked ML-KEM key. */
class ResealShare(val id: String, val granteeUserId: String, val to: com.hushos.core.SealTo)

/* What one node's served shares and links come to: the share rows re-sealed, the links re-sealed, and why anyone was left out. */
class ResealPlan(val shares: List<ResealShare>, val links: List<JSONObject>, val skipped: List<String>)

/*
 * Which of a node's served shares and links are sealed again: the server's lists are only a claim, so a share is
 * re-sealed only when the ledger holds (node, grantee) and `sealTo` vouches for the keys served for them now (the pin,
 * as this phone's guard allows it: Vault.trustGrantee), and a link only when the ledger maps it to this node. Anything
 * else is left out of the batch and the server revokes it. A person the ledger holds but whose keys fail the check (a
 * changed account waits for Continue) is named in `skipped`; never sealed to X25519 alone.
 */
fun planReseal(nodeId: String, shares: List<JSONObject>, links: List<JSONObject>, ledger: SharingLedger, sealTo: (granteeId: String, served: ServedIdentity) -> com.hushos.core.SealTo): ResealPlan {
    val sealed = ArrayList<ResealShare>()
    val skipped = ArrayList<String>()
    for (share in shares) {
        val granteeId = share.getString("granteeUserId")
        if (!ledger.hasShare(nodeId, granteeId)) continue
        try {
            sealed.add(ResealShare(share.getString("id"), granteeId, sealTo(granteeId, ServedIdentity.from(share.getJSONObject("grantee")))))
        } catch (verdict: Exception) {
            // Left out, the server revokes their share: only a verdict on them may do that (their account changed, they're
            // no longer in Contacts, they can't be sealed to). Anything else (the guard couldn't be read or written, the
            // pin moved meanwhile, settings refused, no network) stops the whole rotation before anything is sent, and
            // the next attempt (PendingRotations) tries again.
            // Full settings are no verdict on anyone (the sealer seals a legacy pin's own keys unsaved instead).
            val about = verdict is AccountChanged || verdict is SharingRefused || (verdict is ContactProblem && verdict.message != Settings.CONTACTS_FULL)
            if (!about) throw verdict
            skipped.add(verdict.message ?: "Someone lost access.")
        }
    }
    return ResealPlan(sealed, links.filter { ledger.hasLink(it.getString("id"), nodeId) }, skipped)
}

/*
 * The keys to seal to for a grantee the server names, as this phone's guard allows (Vault.trustGrantee): kept per
 * person and the full identity served, so another batch serving other keys for them is judged again, never sealed to
 * what was judged over these. Someone no longer in Contacts is left out.
 */
internal fun Vault.granteeSealer(pins: Settings): (String, ServedIdentity) -> com.hushos.core.SealTo {
    val judged = HashMap<String, com.hushos.core.SealTo>()
    return { granteeId, served ->
        val pin = pins.pinOf(granteeId) ?: throw SharingRefused("Someone no longer in Contacts lost access.")
        val grantee = Contact(granteeId, pin.name, pin.email, served)
        judged[grantee.trustKey] ?: trustGrantee(grantee, follow = false, sealUnsaved = true).also { judged[grantee.trustKey] = it }
    }
}

/*
 * The most a rotation request's body may weigh (ROTATION_REQUEST_BYTES on the web). A batch is sent in parts up to this
 * size, in order, each node whole: a page of widely shared files runs to megabytes (a hybrid share is about 6 KB) and
 * the server applies each node on its own. A node heavier than this goes alone; the server's cap takes the heaviest
 * node its schema allows.
 */
internal const val ROTATION_REQUEST_BYTES = 4 * 1024 * 1024

internal fun rotationParts(workspaceId: String, nodes: JSONArray, limit: Int = ROTATION_REQUEST_BYTES): List<JSONArray> {
    fun bytes(value: Any) = value.toString().toByteArray(Charsets.UTF_8).size
    val empty = bytes(JSONObject().put("workspaceId", workspaceId).put("nodes", JSONArray()))
    val parts = ArrayList<JSONArray>()
    var part = JSONArray()
    var size = empty
    for (i in 0 until nodes.length()) {
        val node = nodes.get(i)
        val weight = bytes(node)
        // A node after the first in a part costs its separating comma too.
        if (part.length() > 0 && size + 1 + weight > limit) {
            parts.add(part)
            part = JSONArray()
            size = empty
        }
        size += (if (part.length() > 0) 1 else 0) + weight
        part.put(node)
    }
    if (part.length() > 0) parts.add(part)
    return parts
}

/*
 * The nodes of a batch that may be sealed now: none whose parent is in the same batch (its fresh key would still be
 * pending, so the server could take the child and refuse the parent). Parents come first in the work, so a later batch
 * brings each deferred child once its parent's key is confirmed.
 */
internal fun deferChildren(nodes: List<RotationWorkNode>): List<RotationWorkNode> {
    val inBatch = nodes.map { it.node.id.lowercase() }.toSet()
    return nodes.filter { entry -> entry.node.parentId?.lowercase()?.let { it in inBatch } != true }
}

/*
 * Where a walk asks for work next, as the iPhone's WorkCursor. A page that took its new keys, all but what doesn't open,
 * is passed. One that took some of them otherwise (a refusal, children held back for a later batch) starts the work over,
 * so parents come first. One that took none is passed too: what can't take a new key yet, or ever, stays in the work and
 * comes first in it, so starting over there would hide everything after a page of it. Four rounds of the whole work in a
 * row with nothing applied, and the walk can't finish.
 */
internal class WorkCursor {
    var after: String? = null
        private set
    private var idle = 0
    private var moved = false

    /* `settled`: each node of the page was applied, or doesn't open. False once the walk can't finish. */
    fun next(page: RotationWork, applied: Int, settled: Boolean): Boolean {
        if (applied > 0) moved = true
        // A page that names itself as the next one is the last.
        after = if (page.nodes.isEmpty() || (applied > 0 && !settled)) null else page.nextCursor?.takeIf { it != after }
        if (after != null) return true
        idle = if (moved) 0 else idle + 1
        moved = false
        return idle <= 3
    }
}

/*
 * The keys of `names` wait for a later version of the app: the server takes no key change from this one, or not every item's.
 * Null for an item this phone can't open, and for one of which some keys did change. `finished`: how many others went through.
 */
internal class KeysNeedUpdate(val names: List<String?>, val finished: Int, refusal: Exception) : Exception(refusal.message, refusal)

/* An item still in a change's work, as `updateFinishes` asks of it. */
internal class LeftItem(val id: String, val parentId: String?, val changeSeq: Int)

/*
 * Whether only a newer version of the app can finish a change that stopped: every item still in its work (`left`, parents first) is
 * one the server last answered `unsupported`, at the change number it has now, or is inside such an item. The web and the iPhone
 * ask the same (update-finishes-cases.json).
 */
internal fun updateFinishes(left: List<LeftItem>, unsupported: Map<String, Int>): Boolean {
    val waits = HashSet<String>()
    for (item in left) if (unsupported[item.id] == item.changeSeq || item.parentId in waits) waits.add(item.id) else return false
    return left.isNotEmpty()
}

/* The same of a walk that has nothing more to do, its work read once more. Nothing is left of one another device finished meanwhile. */
internal fun Vault.updateFinishes(look: WalkLook): Boolean {
    if (look.unsupported.isEmpty() || look.walk.fromTheTop() != null) return false
    val left = ArrayList<LeftItem>()
    var after: String? = null
    do {
        val page = api.rotationWork(look.workspaceId, look.rootId, after)
        if (page.done) return false
        page.nodes.mapTo(left) { LeftItem(it.node.id, it.node.parentId, it.node.changeSeq ?: 0) }
        after = page.nextCursor?.takeIf { it != after }
    } while (after != null)
    return updateFinishes(left, look.unsupported)
}

/*
 * Subtree rotation, as the web does it after a share is revoked: every node
 * below the root gets a fresh key at the target epoch, parents first; its
 * metadata, versions, live shares (to keys the pins vouch for) and links are
 * sealed again under it. The server hands out the work in depth order and
 * applies each batch; a node whose parent is not ready yet comes back later.
 * A batch never holds a node beside its parent (`deferChildren`): the children
 * go once the parent's key is the server's.
 *
 * Every record is checked before it is signed again (docs/integrity-design.md,
 * "Re-sealing never launders"): a verified one keeps the ordinary statement,
 * anything else is signed re-sealed. Without the trust set nothing is rotated:
 * it stops before starting and is tried again later (PendingRotations), never
 * marking everything re-sealed for a network blip.
 *
 * A node whose records don't open here is looked at with everything kept for it
 * (Looks.kt), and goes along with what nothing opens, or is set aside. One no
 * look decides (or in a later format) can't be sealed again, nor can what is
 * below it: the walk goes past them, every other node gets its new keys, and
 * then it ends as one that couldn't finish (RotationStuck), never as done.
 */
/*
 * The top of a key change: where it sits, whether or not its own row opens here. `parentId` null: not asked, or the drive's top
 * folder. `frozen`: it is set aside, and its change is begun as one of an item that opens after all.
 */
internal class RekeyTop(val workspaceId: String, val id: String, val isFolder: Boolean, val parentId: String?, val frozen: Boolean = false) {
    constructor(node: NodeView, thawing: Boolean = node.frozen) : this(node.workspaceId, node.id, node.isFolder, node.parentId, thawing)
}

/*
 * What one key change keeps between its turns: what it opens with, what its looks said, and what it came to so far. A turn that
 * wants more of either ends with KeptWanted or LookWanted, and the next goes on from the server's work.
 */
internal class KeyChange : AutoCloseable {
    val spares = KeptSpares()
    var look: WalkLook? = null
        private set
    var done = 0
    val skipped = LinkedHashSet<String>()

    /* The looks of this change; another's (the item's earlier one, walked to its end first) are let go of. */
    fun look(workspaceId: String, rootId: String, target: ULong, signer: String): WalkLook {
        val before = look?.takeIf { it.targetEpoch == target && it.rootId == rootId.lowercase() }
        if (before?.signer == signer) return before
        look?.close()
        return WalkLook(workspaceId, rootId, target, signer).also { it.ownAside = before?.ownAside == true; look = it }
    }

    override fun close() { spares.close(); look?.close() }
}

private sealed interface OpenedName {
    class Read(val words: ByteArray) : OpenedName
    /* An earlier name, back in its place at the next version. */
    class Back(val words: ByteArray, val kept: PutBackName) : OpenedName
    /* Nothing opens it: it goes along. */
    data object Carried : OpenedName
}

/*
 * A node's key and what is sealed under it: its name opened, each version's envelope under the new key. Nothing of it is left out that
 * doesn't open, unless it may go along as it is: a part an earlier change marked, or one a look found nothing opens (`CarriedParts`); a
 * version that does has no envelope here.
 * `key` null when its present envelope opens for nobody and only former keys opened what is in it; `name` null for one already at the target, which
 * is only wrapped again. `hold`: something may have been left out of the look, so what is kept for the item stays. `before`: its
 * key's envelope as it should have been, for one that named another epoch of its folder's than it was made under. The name as its
 * sealed bytes, and a version whatever its envelope holds: what of them this version of the app can't show, a later one's or damage,
 * the change neither stops at nor drops, and a look says of it that it opens.
 */
private class OpenedRecords(val key: ByteArray?, val name: OpenedName? = null, val versions: List<Pair<JSONObject, ByteArray?>> = emptyList(), val hold: Boolean = false, val before: ByteArray? = null)

private fun <T> trying(open: () -> T): T? = try { open() } catch (_: CoreException) { null }

private fun keyContext(node: NodeView) = NodeKeyContext(node.workspaceId, node.id, node.parentId ?: node.workspaceId, node.parentKeyEpoch, node.keyEpoch)

/* What is sealed under a node's key, each part as `name` opens it and `rekey` seals it again, or null for one they don't; null when a part that may not go along doesn't open. */
private fun readRecords(entry: RotationWorkNode, key: ByteArray?, parts: CarriedParts?, name: (MetadataContext, ByteArray) -> ByteArray?,
    rekey: (VersionContext, UInt, ByteArray) -> ByteArray?): OpenedRecords? {
    val node = entry.node
    fun named(at: ULong, envelope: ByteArray?) = envelope?.let { name(MetadataContext(node.workspaceId, node.id, at), it) }
    val back = parts?.putBack
    val own = if (node.metadataUnopened) null else named(node.metadataVersion, trying { base64urlDecode(node.metadataEnvelope) })
    val read = when {
        own != null -> OpenedName.Read(own)
        back != null -> OpenedName.Back(named(back.metadataVersion, back.envelope) ?: return null, back)
        node.metadataUnopened || parts?.name == true -> OpenedName.Carried
        else -> return null
    }
    val along = parts?.versions.orEmpty().map { it.lowercase() }.toSet()
    return OpenedRecords(key, read, entry.versions.map { row ->
        val marked = row.optBoolean("unopened")
        val sealed = if (marked) null else trying { base64urlDecode(row.getString("contentKeyEnvelope")) }?.let {
            rekey(VersionContext(node.workspaceId, node.id, row.getString("id"), row.getString("objectId")), row.getInt("contentSuite").toUInt(), it)
        }
        if (sealed == null && !marked && row.getString("id").lowercase() !in along) return null
        row to sealed
    }, hold = parts?.hold == true)
}

/* Everything of one node a key change seals again, opened with what this device holds; null when some of it doesn't. */
private fun openRecords(entry: RotationWorkNode, held: ByteArray?, wrappedUnder: ByteArray, target: ULong, fresh: ByteArray, parts: CarriedParts?): OpenedRecords? {
    val node = entry.node
    val key = held ?: trying { nodeOpen(keyContext(node), wrappedUnder, base64urlDecode(node.keyEnvelope)) } ?: return null
    if (node.keyEpoch >= target) return OpenedRecords(key)
    return readRecords(entry, key, parts, { ctx, envelope -> trying { metadataWordsOpen(ctx, key, envelope) } }) { ctx, suite, envelope ->
        trying { versionRekey(ctx, suite, key, fresh, envelope) }
    }
}

/*
 * A node that doesn't open under its folder's key at the label it names, tried with the folder's present key at that label:
 * what a phone wrote while its own key change had the folder's batch out, under the key that batch then gave the folder
 * (1.15.1 and older on Android). Only someone holding the folder's present key could have made such a wrap. Counted only
 * when its name and every version open too, whatever epoch it is at; null otherwise, and it goes on as one that doesn't open.
 * Wrapped as it should have been, too, for the server to keep as its envelope before: a device that resumes the walk opens what
 * is still under that key with it.
 */
private fun recovered(entry: RotationWorkNode, present: ByteArray, wrappedUnder: ByteArray?, target: ULong, fresh: ByteArray): OpenedRecords? {
    val node = entry.node
    val opened = openRecords(entry, null, present, ULong.MAX_VALUE, fresh, null) ?: return null
    val key = opened.key ?: return null
    if (node.keyEpoch >= target) return OpenedRecords(key)
    return OpenedRecords(key, opened.name, opened.versions, before = wrappedUnder?.let { trying { nodeWrap(keyContext(node), it, key) } })
}

/* How long a grant the ledger doesn't hold keeps its node waiting, from when this device first met it in a key change. */
internal const val UNKNOWN_GRANT_WAIT_MS = 10 * 60_000L

/* Whether every one of these grants has been unknown to the ledger for longer than that; each first met now is noted. */
internal fun Vault.grantsLongUnknown(ids: List<String>): Boolean {
    val now = grantClock()
    return ids.map { unknownGrants.getOrPut(it.lowercase()) { now } }.all { now - it > UNKNOWN_GRANT_WAIT_MS }
}

/*
 * The same for a node `openRecords` refused, with every key its folder and it have had (KeptSpares, or a look's), each record by
 * the one that opens it: a device that still held a swapped key wrote under it. Null when something of it opens under none.
 */
private fun openWithKept(entry: RotationWorkNode, wrappedUnder: ByteArray?, target: ULong, fresh: ByteArray, parts: CarriedParts?, kept: List<KeptKeys>): OpenedRecords? {
    val node = entry.node
    val ctx = keyContext(node)
    val envelope = trying { base64urlDecode(node.keyEnvelope) } ?: return null
    val key = wrappedUnder?.let { trying { nodeOpen(ctx, it, envelope) } } ?: kept.firstOpening { it.openNode(ctx, envelope) }
    if (node.keyEpoch >= target) return key?.let { OpenedRecords(it) }
    // Nothing goes along with an item whose key doesn't open. One looked at has a key that does, kept from before a move.
    if (key == null && entry.marked && parts == null) return null
    return readRecords(entry, key, parts, { at, name ->
        key?.let { trying { metadataWordsOpen(at, it, name) } } ?: kept.firstOpening { it.openMetadataWords(at, node.keyEpoch, name) }
    }) { at, suite, sealed ->
        key?.let { trying { versionRekey(at, suite, it, fresh, sealed) } } ?: kept.firstOpening { it.rekeyVersion(at, node.keyEpoch, suite, fresh, sealed) }
    }
}

/* A node a rotation on this device re-keyed: its applied epoch, and the key its unreached children are wrapped under. */
internal class RotatedKey(val root: String, val epoch: ULong, val previousEpoch: ULong, val previousKey: ByteArray)

/* This account's keys are others than when the turn began: the next one begins with them. */
internal class KeysMoved : Exception()

internal fun Vault.rotateSubtree(item: RekeyTop, progress: (Int) -> Unit, change: KeyChange, started: (target: ULong) -> Unit = {}): RotationResult {
    val ws = item.workspaceId
    val rootId = item.id
    // As the server has them now, and before the check of who signed what: an identity another device replaced or upgraded
    // would seal shares the server refuses, and what its keys signed is judged by the ones in use.
    val keys = servedIdentityKeys()
    val trust = trustForWrite(again = true)
    val target = api.startRotation(ws, rootId, item.frozen).also(started)
    val (spares, skipped) = change.spares to change.skipped
    val look = change.look(ws, rootId, target, keys.signingPublicKey)
    // The root's chain must be open: its parent key is what the new root key wraps under. Only the item and the folders
    // above it: what else is in its folder is none of this, and a row there that doesn't open must not stop it.
    var rows = emptyList<NodeView>()
    for (folder in listOfNotNull(rootId.takeIf { item.isFolder }, item.parentId)) {
        try { rows = openWalkChain(folder, ws); break } catch (trashed: ApiError) {
            // In the Trash a folder isn't listed: the folder above it is, or the keys are the ones held.
            if (trashed.code != "trashed") throw trashed
        }
    }
    // What may be sealed again: the owner's ledger and pins, never the server's list alone.
    var settings = loadSettings()
    var ledger = settings.ledger
    var sealTo = granteeSealer(settings)
    val epochs = HashMap<String, ULong>().apply { nodes.rowsIn(ws).forEach { put(it.id, it.node.keyEpoch) } }
    val seals = ShareSeals.of(context)
    val previous = HashMap<String, Pair<ULong, ByteArray>>()
    // What an earlier run of this rotation already had applied: those nodes are at their new epoch, and the keys before
    // it still open what that run didn't reach (their rows were dropped to be read again).
    for ((at, kept) in rotatedKeys.entries.toList()) {
        if (at.first != ws) continue
        // A row read since at another epoch (another device went on) is what holds: the kept key is stale.
        val row = nodes.row(ws, at.second)
        if (row != null && row.node.keyEpoch != kept.epoch) { rotatedKeys.remove(at); continue }
        epochs[at.second] = kept.epoch
        previous[at.second] = kept.previousEpoch to kept.previousKey
    }
    var cursor = WorkCursor()
    // What couldn't be sealed again here, and what is below it, which waits for its folder's new key.
    val damaged = HashSet<String>()
    var newer = false
    /*
     * The keys this walk gave nodes whose batch the server hasn't taken yet. Never in the vault's cache until it has: an
     * upload, a new version, a rename, a share or a link on another thread would seal under one with the label of the key the
     * server still holds, and if the batch is refused that key is gone, and with it what was sealed. The cache gets each once
     * the server applied it.
     */
    val pending = HashMap<String, ByteArray>()
    fun keyOf(id: String): ByteArray? = pending[id] ?: nodes.key(ws, id)

    fun parentKey(parentId: String?, epoch: ULong): ByteArray? {
        // Only this account's own drive has its root under the workspace key.
        if (parentId == null) return if (ws == workspaceId) workspaceKeyBytes() else null
        if (epochs[parentId] == epoch) keyOf(parentId)?.let { return it }
        previous[parentId]?.let { if (it.first == epoch) return it.second }
        // Re-keyed before this run (the app stopped, or another device): the key before, as the server still serves it.
        nodes.previousKey(ws, parentId, epoch)?.let { return it }
        return null
    }

    // A folder's key as the server holds it, opened from its row: one re-keyed with a key this walk never made (another device's
    // batch won it, this one's coming back stale, or another device's run got there first), or one whose name nothing opens, which
    // `open` keeps nothing of. The key before stays beside it for the children still wrapped under that: the one this device held,
    // or the one served.
    fun adoptServedKey(served: NodeView) {
        val row = served.whole()
        val parentId = row.id
        val held = keyOf(parentId)
        val heldEpoch = epochs[parentId]
        if (row.workspaceId != ws || row.envelopeSuite != ENVELOPE_SUITE || (held != null && (heldEpoch ?: 0uL) >= row.keyEpoch)) return
        val under = parentKey(row.parentId, row.parentKeyEpoch) ?: return
        val key = trying { nodeOpen(keyContext(row), under, base64urlDecode(row.keyEnvelope)) } ?: return
        if (held != null && heldEpoch != null) {
            previous[parentId] = heldEpoch to held
            holding { rotatedKeys[ws to parentId] = RotatedKey(rootId, row.keyEpoch, heldEpoch, held) }
        } else row.previousKey?.let { before ->
            val above = parentKey(row.parentId, before.parentEpoch) ?: return@let
            trying { nodeOpen(NodeKeyContext(ws, parentId, row.parentId ?: ws, before.parentEpoch, before.epoch), above, base64urlDecode(before.envelope)) }
                ?.let { previous[parentId] = before.epoch to it }
        }
        // The server's own, applied: the cache's from now. Its row (at the old epoch) goes first, so nothing reads the new key
        // beside it; it is read again, and the catalogue lists children through it.
        nodes.forget(ws, parentId)
        pending.remove(parentId)
        nodes.putKey(ws, parentId, key)
        epochs[parentId] = row.keyEpoch
        catalogueState = CatalogueState.IDLE
    }
    rows.forEach(::adoptServedKey)

    // Nothing more can take new keys: the change's own item set aside where a folder above it is why, else the walk can't finish.
    fun passed() {
        if (!setOwnItemAside(look)) throw if (updateFinishes(look)) RotationOutdated() else if (newer) NewerFormat() else RotationStuck()
        cursor = WorkCursor()
    }

    try {
        while (true) {
            val work = api.rotationWork(ws, rootId, cursor.after)
            if (work.done) break
            if (work.nodes.isEmpty()) {
                if (!cursor.next(work, applied = 0, settled = false)) passed()
                continue
            }
            // A node of another workspace is not this rotation's; one in a later format can't be re-sealed here.
            if (work.nodes.any { it.node.workspaceId != ws }) throw ApiError(502, "HushOS answered with nodes of another drive.")
            for (entry in work.nodes) if (entry.node.envelopeSuite != ENVELOPE_SUITE) { damaged.add(entry.node.id); newer = true }
            // Parents come first in the work, so what is below a damaged one is marked with it, however deep.
            for (entry in work.nodes) if (entry.node.id !in damaged && entry.node.parentId in damaged) damaged.add(entry.node.id)
            val ready = deferChildren(work.nodes).filter { it.node.id !in damaged }
            for (parentId in ready.mapNotNull { it.node.parentId }.toSet()) {
                if (nodes.row(ws, parentId) == null && parentId !in epochs) {
                    for (row in runCatching { openWalkChain(parentId, ws) }.getOrDefault(emptyList())) {
                        if (row.id !in epochs) nodes.row(ws, row.id)?.let { epochs[row.id] = it.node.keyEpoch }
                        adoptServedKey(row)
                    }
                }
            }
            for (parentId in ready.filter { it.node.id != rootId }.mapNotNull { it.node.parentId }.toSet()) {
                if (parentKey(parentId, target) == null) runCatching { api.children(parentId, ws, null).folder }.getOrNull()?.let(::adoptServedKey)
            }
            val batch = JSONArray()
            // What each node's re-sealed shares were sealed with, recorded once the server took that node.
            val sealedIn = HashMap<String, Map<String, ShareSeals.Seal>>()
            // Whom each node was sealed again without, and why: said only of a node the server took from here. One another device
            // sealed first may have kept them.
            val leftOut = HashMap<String, List<String>>()
            // What each node of this batch held before it was given a key here: a key becomes the node's own only once the
            // server applied the batch. Whatever stops it (a grantee check that isn't a verdict, a failure while sealing, a
            // dropped send) or refuses a node, those nodes get their old keys back, so the vault is as it was and a retry walks
            // them again from the keys the server holds (the web drops a stopped batch's keys the same way).
            val staged = HashMap<String, Triple<ByteArray?, ULong?, Pair<ULong, ByteArray>?>>()
            fun stage(id: String) {
                if (id !in staged) staged[id] = Triple(pending[id], epochs[id], previous[id])
            }
            fun unstage(ids: Collection<String>) {
                for (id in ids) {
                    val (key, epoch, prior) = staged[id] ?: continue
                    if (key == null) pending.remove(id) else pending[id] = key
                    if (epoch == null) epochs.remove(id) else epochs[id] = epoch
                    if (prior == null) previous.remove(id) else previous[id] = prior
                }
            }
            var sending = false
            // Whether the server refused an item that shares were sealed for.
            var refused = false
            var applied = 0
            // What the server took of this batch.
            val landed = HashSet<String>()
            try {
                for (entry in ready) {
                    val node = entry.node
                    // The folder's key as it is now: at the target, or above it for one made while the change ran. The top's own folder may
                    // have had new keys since the top was wrapped under it (one set aside, that opened again).
                    val newParentEpoch = maxOf(if (node.id == rootId) node.parentKeyEpoch else target, node.parentId?.let { epochs[it] } ?: 0uL)
                    val wrappedUnder = parentKey(node.parentId, node.parentKeyEpoch)
                    val wrapUnder = parentKey(node.parentId, newParentEpoch)
                    if (wrapUnder == null) {
                        // Its folder is what doesn't open.
                        node.parentId?.let(look::shut)
                        continue
                    }
                    // Opened whole before anything of it is made or staged: one that doesn't is passed over, never the batch's end.
                    // Then with what a look said of it, and with every key it and its folder have had; last, under an earlier label than
                    // the folder's present key, with that present key; wrapped below under the label it truly has.
                    val looked = look.parts(node)
                    val fresh = randomBytes(32u)
                    fun opened(kept: List<KeptKeys>): OpenedRecords? = openWithKept(entry, wrappedUnder, target, fresh, looked?.parts, kept)
                        ?: if (entry.marked || node.parentKeyEpoch >= target || node.id == rootId || wrapUnder.contentEquals(wrappedUnder)) null
                        else recovered(entry, wrapUnder, wrappedUnder, target, fresh)
                    // The kept keys it was tried with.
                    var tried = listOfNotNull(looked?.keys)
                    var records = wrappedUnder?.let { openRecords(entry, if (epochs[node.id] == node.keyEpoch) keyOf(node.id) else null, it, target, fresh, looked?.parts) }
                    if (records == null && looked != null) records = opened(listOf(looked.keys))
                    if (records == null) {
                        // Not broken before it was looked at with everything kept for it: after this page, in no turn.
                        if (look.failed(node)) continue
                        tried = spares.around(node) ?: continue
                        records = opened(tried)
                    }
                    if (records == null) {
                        android.util.Log.w("HushOSRotation", "passed over a node that doesn't open")
                        damaged.add(node.id)
                        continue
                    }
                    val old = records.key
                    val wire = JSONObject().put("id", node.id).put("changeSeq", node.changeSeq ?: 0).put("parentKeyEpoch", newParentEpoch.toLong())
                    if (records.name == null) {
                        if (old == null) continue
                        // Already at the target, only wrapped under an unrotated parent: the same key, rewrapped.
                        val envelope = nodeWrap(NodeKeyContext(ws, node.id, node.parentId ?: ws, newParentEpoch, node.keyEpoch), wrapUnder, old)
                        wire.put("keyEnvelope", base64urlEncode(envelope)).put("rotated", JSONObject.NULL)
                        stage(node.id)
                        pending[node.id] = old
                        epochs[node.id] = node.keyEpoch
                        batch.put(wire)
                        continue
                    }
                    val envelope = nodeWrap(NodeKeyContext(ws, node.id, node.parentId ?: ws, newParentEpoch, target), wrapUnder, fresh)
                    // Every re-sealed envelope is signed by the account running the rotation, at the node's unchanged metadata
                    // version, as the record checked before: ordinary only when it verified. A name nothing opens goes along as it is:
                    // the server keeps it, with its writer's signature.
                    val rotated = JSONObject().put("metadataEnvelope", JSONObject.NULL).put("metadataSignature", JSONObject.NULL)
                    fun seal(words: ByteArray, version: ULong, prior: Integrity) {
                        val sealed = metadataWordsSeal(MetadataContext(ws, node.id, version), fresh, words)
                        rotated.put("metadataEnvelope", base64urlEncode(sealed))
                            .put("metadataSignature", signMetadata(ws, node.id, if (node.isFolder) NodeKind.FOLDER else NodeKind.FILE, version, sealed, prior))
                    }
                    when (val name = records.name) {
                        is OpenedName.Read -> seal(name.words, node.metadataVersion, unjudgedPrior(node) ?: metadataVerdict(node, trust))
                        is OpenedName.Back -> {
                            seal(name.words, node.metadataVersion + 1uL, name.kept.prior)
                            rotated.put("metadataFromKept", name.kept.metadataVersion.toLong())
                        }
                        else -> {}
                    }
                    val versions = JSONArray()
                    for ((version, resealed) in records.versions) {
                        if (resealed == null) {
                            versions.put(JSONObject().put("id", version.getString("id")).put("contentKeyEnvelope", JSONObject.NULL).put("signature", JSONObject.NULL))
                            continue
                        }
                        val ctx = VersionContext(ws, node.id, version.getString("id"), version.getString("objectId"))
                        val suite = version.getInt("contentSuite").toUInt()
                        val envelope = version.getString("contentKeyEnvelope")
                        val signature = version.optString("signature").takeIf { !version.isNull("signature") && it.isNotEmpty() }
                        val prior = unjudgedPrior(signature) ?: versionVerdict(ws, node.id, ctx.versionId, ctx.objectId, suite, envelope,
                            version.optJSONObject("signer")?.optString("id")?.ifEmpty { null }, signature, trust)
                        versions.put(JSONObject().put("id", version.getString("id")).put("contentKeyEnvelope", base64urlEncode(resealed))
                            .put("signature", signVersion(ws, node.id, ctx.versionId, ctx.objectId, suite, resealed, prior)))
                    }
                    // A share or link made since the ledger was read (one made during this walk is): read again, or it would be left
                    // out, and the server ends what a key change doesn't carry.
                    fun unknown() = entry.shares.any { !ledger.hasShare(node.id, it.getString("granteeUserId")) } || entry.links.any { !ledger.hasLink(it.getString("id"), node.id) }
                    if (unknown()) {
                        settings = loadSettings()
                        ledger = settings.ledger
                        sealTo = granteeSealer(settings)
                        // Still not in it: its maker may not have saved it yet (the ledger goes after the grant). Left for a later page,
                        // and past the walk's rounds the change waits, as for any node it can't send. Not for ever: a maker stopped between
                        // the two never saves it, and nothing else records it, so ten minutes after this device first met it, it is left
                        // out as any grant the ledger doesn't hold, and the server ends it.
                        val strangers = entry.shares.filter { !ledger.hasShare(node.id, it.getString("granteeUserId")) }.map { it.getString("id") } +
                            entry.links.map { it.getString("id") }.filter { !ledger.hasLink(it, node.id) }
                        if (strangers.isNotEmpty() && !grantsLongUnknown(strangers)) continue
                    }
                    val plan = planReseal(node.id, entry.shares, entry.links, ledger, sealTo)
                    leftOut[node.id] = plan.skipped
                    val shares = JSONArray()
                    val sealedHere = HashMap<String, ShareSeals.Seal>()
                    for (share in plan.shares) {
                        val ctx = ShareContext(ws, node.id, target, share.granteeUserId, api.session.userId)
                        shares.put(JSONObject().put("id", share.id).put("shareEnvelope", base64urlEncode(shareSealTo(ctx, fresh, keys, share.to))))
                        val served = entry.shares.firstOrNull { it.optString("id") == share.id }?.optJSONObject("grantee")?.let { ServedIdentity.from(it) }
                        sealedHere[share.id] = ShareSeals.Seal(keys.keyVersion, served?.keyVersion)
                    }
                    sealedIn[node.id] = sealedHere
                    val links = JSONArray()
                    val unsealable = JSONArray()
                    // A link nothing here opens, while what is kept of its item hasn't been read: the item waits for that.
                    var waits = false
                    for (link in plan.links) {
                        val id = link.getString("id")
                        // No sealed secret, a row naming an older derivation, or a secret that no longer opens: a link to end, not a rotation to fail.
                        if (link.isNull("secretEnvelope") || (!link.isNull("kdfVersion") && !LinkKdf.current(link.optInt("kdfVersion")))) { unsealable.put(id); continue }
                        val ctx = LinkContext(ws, node.id, node.keyEpoch, id)
                        val sealedSecret = runCatching { base64urlDecode(link.getString("secretEnvelope")) }.getOrDefault(ByteArray(0))
                        val owned = old?.let { runCatching { linkSecretOpen(ctx, it, sealedSecret) }.getOrNull() }
                            ?: looked?.let { runCatching { it.keys.openLinkSecret(ctx, sealedSecret) }.getOrNull() }
                            ?: (spares.of(node) ?: run { waits = true; null } ?: break).firstOpening { it.openLinkSecret(ctx, sealedSecret) }
                        if (owned == null) { unsealable.put(id); continue }
                        // A password link sealed before the password key was kept cannot be re-sealed without the password.
                        if (link.getBoolean("hasPassword") && owned.fromPassword == null) { unsealable.put(id); continue }
                        val stretched = owned.fromPassword ?: ByteArray(32)
                        val newCtx = LinkContext(ws, node.id, target, id)
                        links.put(JSONObject().put("id", id)
                            .put("linkEnvelope", base64urlEncode(linkSeal(newCtx, fresh, owned.secret, stretched)))
                            .put("secretEnvelope", base64urlEncode(linkSecretSeal(newCtx, fresh, owned.secret, owned.token, stretched))))
                    }
                    if (waits) continue
                    // A past key, or the key of an earlier version, that isn't found with what is here: as a link's secret.
                    if (entry.past != null) {
                        val own = OwnPast(ws, target, trust, keys)
                        val history = entry.history(entry.past) ?: continue
                        var ring = own.ring(entry, history, old, fresh, tried)
                        if (!ring.isWhole()) ring = own.ring(entry, history, old, fresh, tried + (spares.of(node) ?: continue))
                        rotated.put("ring", (ring ?: continue).wire())
                    }
                    if (records.hold) rotated.put("hold", true)
                    records.before?.let { rotated.put("prevKeyEnvelope", base64urlEncode(it)) }
                    wire.put("keyEnvelope", base64urlEncode(envelope)).put("rotated", rotated
                        .put("versions", versions).put("shares", shares)
                        .put("links", links).put("unsealableLinks", unsealable))
                    // From here the node's key is the fresh one; the old one stays reachable for its unrotated children.
                    stage(node.id)
                    if (old == null) previous.remove(node.id) else previous[node.id] = node.keyEpoch to old
                    pending[node.id] = fresh
                    epochs[node.id] = target
                    batch.put(wire)
                }
                if (batch.length() > 0) {
                    // Another identity since the walk began: nothing it sealed or judged goes out beside one the new keys sign.
                    if (identityKeys().keyVersion != keys.keyVersion) throw KeysMoved()
                    sending = true
                    // Sent in parts by size, in order. Each part is settled as it lands, so a later part that stops undoes only
                    // its own nodes: the server applies each node on its own.
                    for (part in rotationParts(ws, batch, rotationPartBytes)) {
                        val ids = (0 until part.length()).map { part.getJSONObject(it).getString("id") }
                        val outcomes = api.rotateNodes(ws, rootId, part)
                        look.answered(outcomes, ready)
                        // A signature the server could not verify is a bug here, not a race: trying again would loop until stuck.
                        if (outcomes.any { it.second == "bad-signature" }) throw ApiError(400, "This wasn’t signed by your keys. Sign in again and retry.")
                        val kept = outcomes.filter { it.second == "ok" || it.second == "already" }.map { it.first }.toSet()
                        applied += kept.size
                        change.done += kept.size
                        landed.addAll(kept)
                        // A node the server refused (or left out) keeps the key it holds there.
                        unstage(ids.filter { it !in kept })
                        // What the server applied is committed here at once, so a later batch that stops has only its own nodes
                        // to undo: their rows (still at the old epoch) are read again, and a re-keyed node's previous key is kept
                        // for the children the walk hasn't reached, past this run if it stops.
                        for (id in ids) {
                            if (id !in kept) continue
                            val epoch = epochs[id]
                            val prior = previous[id]
                            if (epoch != null && prior != null && prior.first != epoch) holding { rotatedKeys[ws to id] = RotatedKey(rootId, epoch, prior.first, prior.second) }
                            // Its row first, then its key: nothing reads the new key beside the row from before.
                            nodes.forget(ws, id)
                            pending.remove(id)?.let { nodes.putKey(ws, id, it) }
                        }
                        ids.forEach { staged.remove(it) }
                        if (kept.isNotEmpty()) catalogueState = CatalogueState.IDLE
                        if (outcomes.any { it.second == "stale" && sealedIn[it.first]?.isNotEmpty() == true }) refused = true
                        for ((id, outcome) in outcomes) if (outcome == "ok") {
                            sealedIn[id]?.let { seals.record(it) }
                            leftOut[id]?.let { skipped.addAll(it) }
                        }
                    }
                }
            } catch (stopped: Exception) {
                unstage(staged.keys.toList())
                // A send whose answer never came may have landed: those nodes are read from the server again, under whichever
                // keys it holds, rather than trusted from what this vault opened before.
                if (sending) {
                    staged.keys.forEach { nodes.forget(ws, it) }
                    // The catalogue lists children through those rows: answered from it now, the folders would lose them.
                    catalogueState = CatalogueState.IDLE
                }
                throw stopped
            }
            progress(change.done)
            // An upgrade elsewhere keeps the signing key, so only a refused share tells of it: asked, and gone on with the new keys.
            if (refused && servedIdentityKeys().keyVersion != keys.keyVersion) throw KeysMoved()
            // What didn't open is looked at with everything kept for it, in no turn, and the work read again from its top. What opens but
            // for a page still to be read: the others have their keys, and the change goes on from here once it is.
            if (look.walk.wanted()) throw LookWanted()
            if (spares.wanted) throw KeptWanted()
            if (!cursor.next(work, applied, settled = work.nodes.all { it.node.id in damaged || it.node.id in landed })) passed()
        }
    } catch (error: Exception) {
        // Refused as no key change running (404), or no answer at all: another device (the web, say) may have walked this one to
        // its end meanwhile. Asked again; ended there, it is ended here too, and owed no more. Still running, it stops as before.
        if ((error !is NotFound && error !is Unreachable) || !endedElsewhere(ws, rootId, target)) throw error
    }
    // Envelopes changed under every folder: what this device listed is stale. The catalogue lists through those rows, so it stops
    // answering first, whoever sealed them (a change another device ended may have had no batch from here): left ready over none,
    // it would show empty folders and never be built again.
    catalogueState = CatalogueState.IDLE
    nodes.forgetRows()
    // Every node is under the new keys now: no child is left wrapped under a previous one.
    rotatedKeys.entries.removeIf { (at, kept) -> at.first == ws && kept.root == rootId }
    return RotationResult(change.done, skipped.toList(), look.ownAside)
}

/*
 * Whether the server no longer runs the change from `rootId` to `target`: it holds one change a drive at a time, and ends one
 * only once every node under it has its key. Unanswered, answered without saying (`runningRotation`), or in a drive that isn't
 * this account's (the server is asked about this one alone), it is taken as still running.
 */
private fun Vault.endedElsewhere(ws: String, rootId: String, target: ULong): Boolean {
    if (!ws.equals(workspaceId, ignoreCase = true)) return false
    val running = try { api.runningRotation(ws) } catch (_: Exception) { return false }
    return running == null || !running.first.equals(rootId, ignoreCase = true) || running.second != target
}

/*
 * When an owed key change is tried again after a try that didn't finish it: with the next sync, then after the iPhone's pauses
 * (OwedRetry, RotationsOwed.swift), the last of them for as long as it stays owed. What an answer from the server won't mend
 * gets one more try after the longest pause, and what doesn't open here, or takes a newer version of the app, none: they wait for
 * the app's next start then.
 */
internal class OwedRetry {
    private var failures = 0
    private var answered = false
    private var next = 0L

    fun due(now: Long): Boolean = now >= next

    fun failed(error: Throwable, now: Long) {
        next = when {
            error is ItemUnreadable || error is RotationStuck || error is RotationOutdated || error is NewerFormat -> Long.MAX_VALUE
            passes(error) -> now + PAUSES_MS[minOf(failures++, PAUSES_MS.lastIndex)]
            answered -> Long.MAX_VALUE
            else -> { answered = true; now + PAUSES_MS.last() }
        }
    }

    companion object {
        val PAUSES_MS = longArrayOf(0, 30_000, 2 * 60_000, 10 * 60_000)

        /* Whether an answer, whom to trust, or another key change's end may be all that is missing. */
        private fun passes(error: Throwable): Boolean = FamilySync.mayPass(error) || error is DriveRefused || error is TrustUnavailable ||
            (error is ApiError && (error.status == 403 || error.code == "rotating"))
    }
}

/*
 * Rotations started and not finished: one that stopped (the trust set didn't load, the network dropped) is tried again
 * after a sync (`OwedRetry`) and at the next Drive open, so a revoke never leaves a subtree half re-locked for long. Account
 * data: a sign-out removes it.
 *
 * Each entry is a stop's, and only a rotation started after that stop landed may clear it: one already running may have
 * sealed the item's new key to the person before. The server hands a running rotation back to whoever asks for one, so an
 * entry names the target of the one started for it (`began`); an entry without it starts its own once that one ends.
 */
class PendingRotations(private val file: java.io.File) {
    private fun read(): JSONObject = runCatching { JSONObject(file.readText()) }.getOrDefault(JSONObject())

    private fun write(json: JSONObject) {
        file.parentFile?.mkdirs()
        val next = java.io.File(file.path + ".next")
        next.writeText(json.toString())
        if (!next.renameTo(file)) { file.writeText(json.toString()); next.delete() }
    }

    class Entry(val stamp: Long, val began: ULong?)

    private fun entry(json: JSONObject, key: String): Entry? = when {
        !json.has(key) -> null
        // The stamp alone: nothing was started for it yet, or an earlier version kept it.
        else -> json.optJSONObject(key)?.let { Entry(it.getLong("at"), it.optLong("began", 0L).takeIf { target -> target > 0 }?.toULong()) } ?: Entry(json.optLong(key), null)
    }

    fun entry(workspaceId: String, nodeId: String): Entry? = synchronized(LOCK) { entry(read(), "$workspaceId/$nodeId") }

    /* Owed from now, whatever was started before: the entry's own stamp, later than every other's. */
    fun add(workspaceId: String, nodeId: String): Entry = synchronized(LOCK) {
        val json = read()
        val stamp = maxOf(System.currentTimeMillis(), (json.keys().asSequence().mapNotNull { entry(json, it)?.stamp }.maxOrNull() ?: 0L) + 1)
        write(json.put("$workspaceId/$nodeId", stamp))
        Entry(stamp, null)
    }

    /* The rotation started for `entry`, while that is still the one owed. */
    fun began(workspaceId: String, nodeId: String, entry: Entry, target: ULong) = synchronized(LOCK) {
        val json = read()
        val key = "$workspaceId/$nodeId"
        if (entry(json, key)?.stamp == entry.stamp) write(json.put(key, JSONObject().put("at", entry.stamp).put("began", target.toLong())))
    }

    /* Owed no more; with `entry`, only while that is still the one owed (another stop may owe the item again since). */
    fun remove(workspaceId: String, nodeId: String, entry: Entry? = null) = synchronized(LOCK) {
        val json = read()
        val key = "$workspaceId/$nodeId"
        val now = entry(json, key)
        if (now != null && (entry == null || now.stamp == entry.stamp)) { json.remove(key); write(json) }
    }

    /* (workspace, node) pairs, oldest first. */
    fun all(): List<Pair<String, String>> = synchronized(LOCK) {
        val json = read()
        json.keys().asSequence().toList().sortedBy { entry(json, it)?.stamp }.mapNotNull { key ->
            key.split("/").takeIf { it.size == 2 }?.let { it[0] to it[1] }
        }
    }

    companion object {
        private val LOCK = Any()
        const val FILE = "pending-rotations.json"

        fun of(context: android.content.Context) = PendingRotations(java.io.File(context.filesDir, FILE))
    }
}
