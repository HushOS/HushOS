package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.BatchRefusal
import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotCaughtUp
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Purged
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.Rekey
import com.hushos.app.data.families.rekeyFamilyItem
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.trust.unjudgedPrior
import com.hushos.core.CoreException
import com.hushos.core.ItemAt
import com.hushos.core.KeptWorkspaceKey
import com.hushos.core.LookAnswer
import com.hushos.core.LookAsk
import com.hushos.core.LookPaths
import com.hushos.core.LookStep
import com.hushos.core.LookedParts
import com.hushos.core.SetAsideResult
import com.hushos.core.WaitingTold
import com.hushos.core.WalkLooks
import com.hushos.core.judgeLook
import com.hushos.core.keptPageRefusal
import org.json.JSONObject

/*
 * The items a key change couldn't re-key, looked at with everything kept for them (docs/drive-design.md, "Items that don't open in
 * a key change"; the iPhone's Vault+Looks). An item whose key opens gets new keys, with what opens with nothing taken along as it
 * is, or an earlier name put back; one whose key opens with nothing is set aside, and the change closes around it. What is decided
 * is decided in the core (`WalkLooks`), held to the web by look-cases.json; here is what is asked, sent and opened. Only the
 * owner's device, or in a family folder a manager's, is served a look: anyone else's walk goes past such items, for theirs to finish.
 */
internal class WalkLook(workspaceId: String, rootId: String, val targetEpoch: ULong, val signer: String? = null) : AutoCloseable {
    val workspaceId = workspaceId.lowercase()
    val rootId = rootId.lowercase()
    /* `signer` is the signing key in use as its looks were judged: another since, and they are judged again. */
    val walk = WalkLooks(this.workspaceId, this.rootId, targetEpoch)
    /* Items given a key again: no work, so asked for by themselves and sent first, the one above before what is in it. */
    val extra = ArrayList<RotationWorkNode>()
    /* The change's own item was set aside. */
    var ownAside = false
    /* What the server last answered `unsupported`, at the change number it was sent at (`updateFinishes`). */
    val unsupported = HashMap<String, Int>()

    /* The walk couldn't re-key it. Whether a look at it is still to come. */
    fun failed(node: NodeView): Boolean = walk.failed(node.id, (node.changeSeq ?: 0).toULong())

    /* A folder nothing here opens, of which the walk has no row. */
    fun shut(folderId: String) { walk.failed(folderId, null) }

    /* The same for a folder in a family's change: owed a key before the change may end. */
    fun owes(folderId: String) { walk.shut(folderId) }

    /*
     * What only a manager's device may send comes from a look, which the server gives no other: a member's phone hears `unsupported`
     * only of what a newer version of the app sends otherwise. Not of a file sent with a past key or an earlier version that nothing
     * here opened (`missing`): a manager's device can go on with it, so it is looked at.
     */
    fun answered(outcomes: List<Pair<String, String>>, sent: List<RotationWorkNode>, missing: Set<String> = emptySet()) {
        for ((id, status) in outcomes) {
            val refused = if (status == "unsupported") sent.firstOrNull { it.node.id == id }?.node else null
            if (refused == null || id in missing) unsupported.remove(id) else unsupported[id] = refused.changeSeq ?: 0
            if (refused != null && id in missing) failed(refused)
        }
    }

    fun parts(node: NodeView): LookedParts? = walk.parts(node.id, (node.changeSeq ?: 0).toULong())

    override fun close() = walk.close()
}

/* Something of a key change didn't open, and a look at it is to be had first: outside its turn (`takeLooks`), and the change goes on. */
internal class LookWanted : Exception()

/* What became of an item the server was asked to set aside. */
class FreezeOutcome(val id: String, val status: String, val changeSeq: ULong?)

/* How long a walk rests when the server has had too many looks from this account (429). */
internal const val LOOK_REST_MS = 10_000L

/* A look as the server sent it, beside what judges it. */
private class LookRows(body: String) {
    private val json = try { JSONObject(body) } catch (refused: org.json.JSONException) { throw KeptUnjudged(refused) }
    private fun items(list: String) = try {
        json.getJSONArray(list).let { rows -> (0 until rows.length()).map(rows::getJSONObject) }.map { KeptPage.Item(NodeView.from(it.getJSONObject("node")), it) }
    } catch (refused: org.json.JSONException) { throw KeptUnjudged(refused) }
    val items = items("items")
    val above = items("above")
}

/*
 * Every look the walk is waiting for, and what follows from each. Whether they found a way through, so that the work is read from
 * its top again. Never in a personal key change's turn, nor with a family folder's fresh keys pending: a judge can take seconds.
 */
internal fun Vault.takeLooks(look: WalkLook, checkStop: () -> Unit = {}): Boolean {
    val ws = look.workspaceId
    val family = isFamilyWorkspace(ws)
    while (true) {
        val ask = look.walk.ask() ?: break
        checkStop()
        if (compareFirst(look, checkStop)) continue
        val (rows, step) = try { askLook(ask, look.walk, ws) } catch (error: Exception) {
            if (cannotLook(error)) { look.walk.refuse(); break }
            if (error is ApiError && error.status == 429) { lookRest(LOOK_REST_MS); continue }
            throw error
        }
        familyTarget(ws)
        // The folders above as they are now, opened as a listing would: one in the Trash is listed by nothing, and what is in it takes
        // its key from it all the same.
        for (row in topsFirst(rows.above.map { it.node })) runCatching { open(row, replace = true) }
        for (name in step.names) {
            val item = rows.items.firstOrNull { it.node.id == name.id } ?: continue
            val source = item.named(name.version)
            look.walk.checked(name.id, if (family) familyKeyChangePrior(FamilySync.metadataRecord(source), ws) else unjudgedPrior(source) ?: namePrior(source))
        }
        if (step.again.isNotEmpty()) giveAgain(step.again, look)
        if (step.freeze.isNotEmpty()) {
            val results = setAside(step.freeze, look.rootId, ws)
            if (results.any { it.done && it.id.equals(look.rootId, ignoreCase = true) }) look.ownAside = true
            opensNowhere(look.walk.setAside(results), ws)
        }
    }
    return look.walk.settle()
}

/* Another key for each of these, at a fresh epoch: they are no work, so asked for by themselves. */
internal fun Vault.giveAgain(ids: List<String>, look: WalkLook) {
    look.walk.givenAgain(ids, api.allocateEpochs(look.workspaceId, ids.size))
    look.extra.addAll(api.rotationItems(look.workspaceId, look.rootId, ids))
}

private fun Vault.setAside(items: List<ItemAt>, root: String, ws: String): List<SetAsideResult> =
    api.freezeNodes(ws, root, items.map { it.id to it.changeSeq }).map { SetAsideResult(it.id, it.status == "ok", it.changeSeq) }

/*
 * At the end of a walk that leaves something, where a folder above the change's own item is why: the item set aside as it is. That
 * folder opens for nobody, or only new keys of its own put it right, and those wait for this change to end. Only while the item has
 * its old key, so that nothing can have been sealed under a new one.
 */
internal fun Vault.setOwnItemAside(look: WalkLook): Boolean {
    if (!look.walk.takeShutAbove()) return false
    val own = api.rotationItems(look.workspaceId, look.rootId, listOf(look.rootId)).firstOrNull()?.node ?: return false
    if (own.keyEpoch >= look.targetEpoch) return false
    look.ownAside = setAside(listOf(ItemAt(own.id, (own.changeSeq ?: 0).toULong())), look.rootId, look.workspaceId).firstOrNull()?.done == true
    return look.ownAside
}

/*
 * Nothing else is left to do in a family's change, and folders are still owed a key: each is looked at once more, and given another
 * if that can be done now, else set aside with the key it had before (the core's `last_try`). False when the server takes neither:
 * the walk stops, and the change stays open. Never said to open nowhere for it, so nothing offers to delete it.
 */
internal fun Vault.lastTry(look: WalkLook, checkStop: () -> Unit): Boolean {
    val last = look.walk.lastTry()
    if (last.look) { takeLooks(look, checkStop); return true }
    if (last.freeze.isEmpty()) return false
    val results = api.freezeNodes(look.workspaceId, look.rootId, last.freeze.map { it.id to it.changeSeq })
    fun with(status: String) = results.filter { it.status == status }.map { it.id }
    if (with("ok").any { it.equals(look.rootId, ignoreCase = true) }) look.ownAside = true
    if (!look.walk.setAsideLast(last.freeze, with("ok"), with("stale"))) return false
    if (look.walk.wanted()) takeLooks(look, checkStop)
    return true
}

/* Each row after the folder it is in. */
internal fun topsFirst(rows: List<NodeView>): List<NodeView> {
    val byId = rows.associateBy { it.id }
    fun depth(row: NodeView): Int {
        var (at, depth) = row.parentId to 0
        while (depth < rows.size) { at = byId[at ?: break]?.parentId ?: break; depth++ }
        return depth
    }
    return rows.sortedBy(::depth)
}

/* Not this account's to look at, a server without looks, or an answer the core refuses: the walk goes past what doesn't open. */
private fun cannotLook(error: Exception) = error is KeptUnjudged || error is NotServed

/* The key that opens the own drive's envelopes, or none for a family folder's, which its ledger has. */
private fun Vault.lookKey(ws: String): KeptWorkspaceKey? {
    if (isFamilyWorkspace(ws)) { familyTarget(ws); return null }
    val own = loadWorkspace()
    if (!own.workspaceId.equals(ws, ignoreCase = true)) throw NotCaughtUp(NotFound("This drive isn’t open here any more."))
    return KeptWorkspaceKey(own.grant?.grant?.workspaceKeyVersion ?: own.root?.parentKeyEpoch ?: 1uL, workspaceKeyBytes() ?: throw Unreachable())
}

private fun Vault.askLook(ask: LookAsk, walk: WalkLooks, ws: String): Pair<LookRows, LookStep> {
    if (closed) throw SessionEnded()
    val key = lookKey(ws)
    val body = NotServed.asking { api.lookAt(ws, ask) }
    // Signed out, or another account's by now: nothing of the answer is opened.
    if (closed) throw SessionEnded()
    return LookRows(body) to judging { if (key != null) walk.answered(listOf(key), body) else areaLedger.lookAnswered(ws, walk, body) }
}

/* The judge's own refusal of a page, told from one that passes by itself. */
private fun <T> judging(judge: () -> T): T = try { judge() } catch (refused: CoreException) {
    throw if (refused.message.orEmpty().contains(keptPageRefusal())) KeptUnjudged(refused) else refused
}

// Set aside

/* Items a look here found nothing opens, at the change number each had then. */
private fun Vault.opensNowhere(items: List<ItemAt>, ws: String) { for (item in items) shutHere["$ws/${item.id.lowercase()}"] = item.changeSeq }

/*
 * Whether this device found that nothing opens the item as it is now: only then may it be deleted forever from where it is said not
 * to open. A server's word is not enough.
 */
fun Vault.opensNowhere(node: NodeView): Boolean =
    node.frozen && node.changeSeq != null && shutHere["${node.workspaceId.lowercase()}/${node.id.lowercase()}"] == node.changeSeq.toULong()

/* What Delete forever came to: it is gone; or it opens again since it was listed, and is where it was, or in the Trash. */
enum class DeletedForever { GONE, OPENS, IN_TRASH }

/*
 * More files came in through links than was told, so it wasn't deleted, and is where it was again. `row`: it as it is now, for the
 * next answer to be about; null where that can't be told, or where it opens by now.
 */
class WaitsInside(val row: NodeView?, val refusal: FilesWaiting) : Exception("Files wait in it.")

/*
 * What one look at one item said: its row as the server has it, in the Trash too, and at which change number that was judged.
 * `shut`: nothing opens it, for certain.
 */
private class LookedAtOne(val row: NodeView, val changeSeq: ULong, val opens: Boolean, val shut: Boolean)

/* One item set aside, looked at with everything kept for it. Null when the server has it no more. */
private fun Vault.lookAtOne(node: NodeView): LookedAtOne? {
    val ws = node.workspaceId.lowercase()
    if (closed) throw SessionEnded()
    val key = lookKey(ws)
    val ask = LookAsk(listOf(node.id), emptyList())
    val body = try { api.lookAt(ws, ask) } catch (error: ApiError) {
        if (error.status != 429) throw error
        // Too many looks in a minute: a rest, and once more.
        lookRest(LOOK_REST_MS)
        api.lookAt(ws, ask)
    }
    if (closed) throw SessionEnded()
    val verdict = LookPaths().use { paths ->
        judging { if (key != null) judgeLook(ws, listOf(key), body, paths, null) else areaLedger.judgeLook(ws, body) }.use { it.looks().firstOrNull() }
    } ?: return null
    val row = JSONObject(body).getJSONArray("items").optJSONObject(0)?.let { NodeView.from(it.getJSONObject("node")) } ?: return null
    val shut = (verdict.answer as? LookAnswer.Freeze)?.sure == true
    if (shut) opensNowhere(listOf(ItemAt(verdict.id, verdict.changeSeq)), ws)
    return LookedAtOne(row, verdict.changeSeq, verdict.answer is LookAnswer.Rekey, shut)
}

/*
 * Deleted forever, from where it is said not to open: only what a look here found nothing opens, as it was listed. Another device
 * may have given it a key that opens since, so it is looked at again in the Trash, and goes only as that look found it.
 * `allowed` as `deletingForGood`'s, `waiting` as `purge`'s: refused for those, `WaitsInside` is thrown.
 */
fun Vault.deleteForever(node: NodeView, waiting: List<WaitingTold> = emptyList(), allowed: () -> Boolean): DeletedForever {
    fun changed() = ApiError(409, "This item changed. Refresh and try again.", "stale")
    fun left(inTrash: Boolean) = if (inTrash) ApiError(409, "It’s in the Trash.", "stale") else changed()
    if (!opensNowhere(node)) throw changed()
    // When this put it in the Trash; null where it was there already.
    val trashedAt = try { trashUnread(node)?.trashedAt } catch (error: ApiError) { if (error.code != "trashed") throw error else null }
    var inTrash = true
    // Changed as it goes, it is looked at once more.
    repeat(2) {
        val now = lookAtOne(node) ?: throw changed()
        inTrash = now.row.trashedAt != null
        if (now.opens) {
            if (now.row.trashedAt == null) {
                nodes.putUnread(now.row)
                foldersChanged(listOf(node.parentId, now.row.parentId))
                return DeletedForever.OPENS
            }
            // Put in the Trash by someone else since: theirs to take out.
            if (now.row.trashedAt != trashedAt) return DeletedForever.IN_TRASH
            return try { restoreUnread(node); DeletedForever.OPENS } catch (_: ApiError) { DeletedForever.IN_TRASH } catch (_: Unreachable) { DeletedForever.IN_TRASH }
        }
        if (!now.shut) throw left(inTrash)
        val answer = try {
            deletingForGood(node.workspaceId, allowed) { family, last ->
                api.purgeFrozen(node.workspaceId, ItemAt(node.id, now.changeSeq), waiting, last).also {
                    if (it is Purged) {
                        if (!family) cataloguePurged.add(node.id)
                        remove(node.workspaceId, node.id)
                    }
                }
            }
        } catch (error: ApiError) {
            val refusal = FilesWaiting.of(error) ?: throw error
            // Put in the Trash for this alone, so taken out again before they are asked again, and looked at where it is then, or
            // the next answer would be about a row that has changed.
            if (trashedAt != null && now.row.trashedAt == trashedAt) {
                try { restoreUnread(node) } catch (failed: Exception) {
                    if (failed is NotAuthenticated || failed is SessionEnded) throw failed
                    failed.rethrowIfCancelled()
                    throw left(inTrash = true)
                }
            }
            val again = try { lookAtOne(node) } catch (failed: Exception) {
                if (failed is NotAuthenticated || failed is SessionEnded) throw failed
                failed.rethrowIfCancelled()
                null
            }
            throw WaitsInside(again?.takeIf { it.shut }?.row, refusal)
        }
        when {
            answer is Purged -> {
                shutHere.remove("${node.workspaceId.lowercase()}/${node.id.lowercase()}")
                return DeletedForever.GONE
            }
            // Put back by someone else as it went, or changed: another look says which.
            answer is BatchRefusal && answer.reason in listOf("changed", "not-trashed") -> {}
            answer is BatchRefusal -> throw ApiError(409, answer.message, answer.reason)
            else -> throw changed()
        }
    }
    throw left(inTrash)
}

/* What a set-aside item's Try again came to: it opens, and has new keys; nothing opens it, for certain; something was out of reach, or isn't this app's to read; another key change is in the way; or it opens, and its new keys take a newer version of the app. */
enum class TriedAgain { OPENED, SHUT, UNSURE, BUSY, OUTDATED }

/* Try again, for an item set aside: a look first, and new keys only if it opens now. */
fun Vault.tryAgain(node: NodeView): TriedAgain {
    val ws = node.workspaceId.lowercase()
    val now = lookAtOne(node) ?: return TriedAgain.UNSURE
    if (!now.opens) return if (now.shut) TriedAgain.SHUT else TriedAgain.UNSURE
    return try {
        val aside = if (isFamilyWorkspace(ws)) when (rekeyFamilyItem(ws, node.id, thawing = true)) {
            Rekey.BUSY, Rekey.WAITS -> return TriedAgain.BUSY
            Rekey.TOP -> return TriedAgain.UNSURE
            Rekey.ASIDE -> true
            Rekey.REKEYED -> false
        } else rekey(RekeyTop(node, thawing = true)).aside
        if (aside) TriedAgain.UNSURE else TriedAgain.OPENED
    } catch (error: ApiError) {
        if (error.code == "rotating") TriedAgain.BUSY else throw error
    } catch (_: RotationStuck) {
        TriedAgain.UNSURE
    } catch (_: RotationOutdated) {
        TriedAgain.OUTDATED
    } catch (_: com.hushos.app.data.families.WalkOutdated) {
        TriedAgain.OUTDATED
    } catch (_: com.hushos.app.data.families.WalkStopped) {
        TriedAgain.UNSURE
    }
}
