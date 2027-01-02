package com.hushos.app.data.vault

import com.hushos.app.data.drive.versionInFull
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotCaughtUp
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.checkWritten
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.families.FamilyKeyLocks
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.Rekey
import com.hushos.app.data.families.rekeyFamilyItem
import com.hushos.app.data.families.unanswered
import com.hushos.app.data.trust.unjudgedPrior
import com.hushos.core.CoreException
import com.hushos.core.KeptAnswer
import com.hushos.core.KeptKeyRepair
import com.hushos.core.KeptKeys
import com.hushos.core.KeptVerdict
import com.hushos.core.KeptWait
import com.hushos.core.KeptWorkspaceKey
import com.hushos.core.MetadataContext
import com.hushos.core.NodeKeyContext
import com.hushos.core.NodeKind
import com.hushos.core.NodeMetadata
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.judgeKept
import com.hushos.core.keptItemPage
import com.hushos.core.keptPageRefusal
import com.hushos.core.metadataSeal
import com.hushos.core.nodeOpen
import org.json.JSONArray
import org.json.JSONObject

/*
 * The keys and names the server kept when someone else's move or rename replaced them (docs/drive-design.md, "Envelopes
 * kept after a move or a rename"; KeptPage in packages/drive/src/api.ts). Only the owner's device, or in a family folder a
 * manager's, is told there are any and served them. It opens them to see what they hold (`judgeKept` in the core, held to
 * kept-cases.json with the web's), confirms the items that are as they should be, and puts the others right without asking:
 * the right key back by a move, the name by a rename, then new keys. The iPhone's twin is Vault+Kept.swift.
 *
 * Run by the app after a sync, behind everything else. The Files provider doesn't.
 */

/* An item this device put right: whose change it was when one person's alone, and null when it names several, or nobody. */
data class RestoredItem(val workspaceId: String, val nodeId: String, val by: String?)

/*
 * What the last answer of a drive's feed said: whether anything is kept, whether a key change replaced something in it that is
 * still to be compared (Replaced.kt), and the drive's change number then.
 */
internal data class KeptSaid(val kept: Boolean, val head: Int, val replaced: Boolean = false)

/* Where the next pass over a drive's kept items goes on (`after`), and whether the ones since its first page moved anything. */
internal class KeptWalk(val head: Int, var after: String? = null, var moved: Boolean = false) {
    /* Items tried since its first page, over every pass: each once, so those that come to nothing never keep the ones behind them from their turn. */
    val tried = HashSet<String>()
}

/* An answer the core refuses to judge, or that doesn't read at all: nothing of it is acted on. */
internal class KeptUnjudged(cause: Throwable) : Exception(cause)

/* A page as the server sent it, beside what judges it: the rows a repair is made from. Closing it wipes the keys it opened. */
internal class KeptPage(private val text: String, private val json: JSONObject, val judged: KeptKeys) : AutoCloseable {
    class Item(val node: NodeView, private val json: JSONObject) {
        /* This row as its name of `version` stood: what is signed for when that one goes back. */
        fun named(version: ULong): NodeView {
            if (version == node.metadataVersion) return node
            val names = json.getJSONArray("names")
            val name = (0 until names.length()).map(names::getJSONObject)
                .firstOrNull { it.getLong("metadataVersion").toULong() == version && it.getLong("keyEpoch").toULong() == node.keyEpoch } ?: return node
            val raw = JSONObject(node.rawJson)
            for (field in listOf("metadataVersion", "metadataEnvelope", "metadataSigner", "metadataSignature", "metadataRekey")) raw.put(field, name.opt(field) ?: JSONObject.NULL)
            return NodeView.from(raw)
        }
    }

    private fun rows(list: String) = json.getJSONArray(list).let { rows -> (0 until rows.length()).map(rows::getJSONObject) }.map { Item(NodeView.from(it.getJSONObject("node")), it) }
    val items: List<Item> by lazy { rows("items") }
    private val above: List<Item> by lazy { rows("above") }
    private val places: KeptPlaces by lazy { KeptPlaces((above + items).map { it.node }) }
    val top: String? by lazy { (above + items).firstOrNull { it.node.parentId == null }?.node?.id }
    val nextCursor: String? = if (json.isNull("nextCursor")) null else json.getString("nextCursor")
    /* The page of one item alone, out of this one; null when the server left something out of it. */
    fun of(id: String): String? = keptItemPage(text, id)
    fun stamp(id: String): ULong = places.stamp(id)

    /* Whether a key change went by it, since nothing opened its key. */
    fun isFrozen(id: String): Boolean = places.path(id).firstOrNull()?.frozen == true

    /* A folder above it is. */
    fun inFrozen(id: String): Boolean = places.path(id).drop(1).any { it.frozen }
    override fun close() = judged.close()
}

/* Where a page's items are. */
internal class KeptPlaces(rows: List<NodeView>) {
    private val byId = rows.associateBy { it.id.lowercase() }

    /* An item and the folders above it on the page, itself first. */
    fun path(id: String): List<NodeView> {
        val path = LinkedHashMap<String, NodeView>()
        var at: String? = id.lowercase()
        while (at != null && at !in path) {
            val node = byId[at] ?: break
            path[at] = node
            at = node.parentId?.lowercase()
        }
        return path.values.toList()
    }

    /* The newest change number among an item and the folders above it. */
    fun stamp(id: String): ULong = path(id).maxOfOrNull { (it.changeSeq ?: 0).toULong() } ?: 0uL
}

/*
 * What this device remembers of its looks at what is kept, by drive. Something nothing here can put right keeps the feed
 * saying `kept` for good, so a drive isn't read again until it changes (`head`), nor, in a busy one, before a rest
 * (`until`); and an item that was left isn't tried again as it was (its change number) for a while. Ids, numbers and times
 * alone, out of backups as every file here, and gone with the account at sign-out.
 */
internal class KeptLooks(private val file: java.io.File, private val now: () -> Long) {
    private fun read(): JSONObject = runCatching { JSONObject(file.readText()) }.getOrDefault(JSONObject())
    private fun left(drive: JSONObject?): Map<String, JSONObject> = drive?.optJSONObject("left")?.let { left -> left.keys().asSequence().associateWith(left::getJSONObject) } ?: emptyMap()

    private fun change(workspaceId: String, edit: (JSONObject) -> Unit) = synchronized(LOCK) {
        val all = read()
        val drive = all.optJSONObject(workspaceId.lowercase()) ?: JSONObject()
        edit(drive)
        val next = java.io.File(file.path + ".next")
        next.writeText(all.put(workspaceId.lowercase(), drive).toString())
        if (!next.renameTo(file)) next.delete()
    }

    /*
     * Whether a drive whose change number is `head` is to be looked at. A clock set back never makes a rest longer than it is.
     * `reach`: what this phone can open now, for what key changes replaced: with another than before, what was left says nothing.
     */
    fun due(workspaceId: String, head: Int, reach: String? = null): Boolean = synchronized(LOCK) {
        val drive = read().optJSONObject(workspaceId.lowercase()) ?: return true
        if (rests(workspaceId)) return false
        return drive.optInt("head", -1) != head || left(drive).values.any { it.getLong("until") <= now() } || (reach != null && reach != drive.optString("reach"))
    }

    /* Whether a drive was looked at too short a time ago, whatever changed since. */
    fun rests(workspaceId: String): Boolean = synchronized(LOCK) { read().optJSONObject(workspaceId.lowercase())?.let { it.optLong("until") - now() in 1..LONG_REST } == true }

    /* What this phone can open now: with another than before, everything left is looked at again. */
    fun reaches(workspaceId: String, reach: String) {
        if (synchronized(LOCK) { read().optJSONObject(workspaceId.lowercase())?.optString("reach") } == reach) return
        change(workspaceId) { it.put("reach", reach); it.remove("left"); it.remove("head") }
    }

    /* A look went through all there is: the drive's change number is kept only when it could do nothing. */
    fun ended(workspaceId: String, head: Int, moved: Boolean) = change(workspaceId) { drive ->
        if (moved || drive.optBoolean("retry")) drive.remove("head") else drive.put("head", head)
        drive.remove("retry")
        drive.put("until", now() + if (moved) REST else LONG_REST)
        drive.put("left", JSONObject(left(drive).filterValues { it.getLong("until") > now() }))
    }

    /* Something failed for a reason that passes with nothing in the drive changed: another look is due after the rest. */
    fun again(workspaceId: String) = change(workspaceId) { it.put("retry", true); it.remove("head") }

    /* `stamp`: the newest change number among the item and the folders above it, so a folder put right frees it at once. */
    fun leave(workspaceId: String, id: String, stamp: ULong, time: Long) = leave(workspaceId, mapOf(id to stamp), time)

    /* `time`: without one, for as long as they are as they are. */
    fun leave(workspaceId: String, items: Map<String, ULong>, time: Long? = null) {
        if (items.isEmpty()) return
        change(workspaceId) { drive ->
            val until = if (time == null) Long.MAX_VALUE else now() + time
            val left = left(drive) + items.map { (id, stamp) -> id.lowercase() to JSONObject().put("changeSeq", stamp.toLong()).put("until", until) }
            drive.put("left", JSONObject(left.entries.sortedByDescending { it.value.getLong("until") }.take(MOST).associate { it.key to it.value }))
        }
    }

    /* The items left as they are now, by id, with the change number each had. */
    fun left(workspaceId: String): Map<String, ULong> = synchronized(LOCK) {
        left(read().optJSONObject(workspaceId.lowercase())).filterValues { it.getLong("until") > now() }.mapValues { it.value.getLong("changeSeq").toULong() }
    }

    companion object {
        private val LOCK = Any()
        const val FILE = "kept-looks.json"
        /* The same for what key changes replaced (Replaced.kt). */
        const val REPLACED_FILE = "replaced-looks.json"
        private const val MINUTE = 60_000L
        /* After a look that changed something, and after one that didn't. */
        const val REST = MINUTE / 2
        const val LONG_REST = 15 * MINUTE
        /* An item that was refused or didn't open; and one no answer came for, which may be the connection's doing. */
        const val SET_ASIDE = 6 * 60 * MINUTE
        const val A_WHILE = 10 * MINUTE
        private const val MOST = 500
    }
}

internal val Vault.keptLooks get() = KeptLooks(java.io.File(context.filesDir, KeptLooks.FILE), keptNow)

/* The most one pass does: the pages it reads, the items it puts right, and those it reads by themselves. The next goes on from there. */
internal const val KEPT_PAGES = 12
internal const val KEPT_REPAIRS = 20
internal const val KEPT_ALONE = 100

/* What one pass may still do: items put right, and items read by themselves (each up to twenty thousand rows). */
internal class KeptBudget(var repairs: Int = 0, var alone: Int = 0) {
    val spent get() = repairs >= KEPT_REPAIRS || alone >= KEPT_ALONE
}

/* The pass's budget is spent: it stops where it is, and the next goes on from the same page. */
private class KeptSpent : Exception()

/* A refusal while judging that passes by itself (a family's keys changing, a folder not open yet): asked for again after a rest. */
internal class KeptPassing(cause: Throwable) : Exception(cause)
/* An item that changes as it is looked at is looked at again this often, then left for the next pass. */
private const val KEPT_TRIES = 3

internal fun Vault.heardKept(workspaceId: String, kept: Boolean?, head: Int?, replaced: Boolean? = null) {
    if (head == null) keptSaid.remove(workspaceId.lowercase()) else keptSaid[workspaceId.lowercase()] = KeptSaid(kept == true, head, replaced == true)
}

private fun Vault.keptDue(ws: String, said: KeptSaid): Boolean =
    said.kept && (ws == workspaceId.lowercase() || isFamilyWorkspace(ws)) && (keptWalks.containsKey(ws) || keptLooks.due(ws, said.head))

/* The drives whose feed said something is kept, and that this device hasn't looked through as they are now: its own first. */
fun Vault.keptToCheck(): List<String> {
    if (closed) return emptyList()
    val own = workspaceId.lowercase()
    return keptSaid.filter { (id, said) -> keptDue(id, said) || replacedDue(id, said) }.keys.sortedWith(compareBy({ it != own }, { it }))
}

/*
 * One pass over what is kept in a drive, and then over what key changes replaced in a family folder (Replaced.kt): an item has
 * its own key back first. Whether it changed anything. `restored` hears of each item put right, as soon as
 * its key or its name is back.
 *
 * Nothing is held while a page is read and judged: the turns syncs and writes share are taken for one item's move and
 * rename, and by a key change as any takes them. Cut off anywhere, the kept rows say the same to the next pass, here or on
 * another device.
 */
fun Vault.checkKept(workspaceId: String, restored: (RestoredItem) -> Unit): Boolean {
    val ws = workspaceId.lowercase()
    val said = keptSaid[ws] ?: return false
    if (!keptRunning.add(ws)) return false
    try {
        val moved = keptDue(ws, said) && settleKept(ws, said, restored)
        return checkReplaced(ws, restored) || moved
    } finally {
        keptRunning.remove(ws)
    }
}

private fun Vault.settleKept(ws: String, said: KeptSaid, restored: (RestoredItem) -> Unit): Boolean {
    val pass = keptWalks[ws] ?: KeptWalk(said.head)
    val looks = keptLooks
    try {
        val budget = KeptBudget()
        repeat(KEPT_PAGES) {
            val next = keptPage(ws, after = pass.after).use { page ->
                // Stopped among this page's items: it is read again, what is left of it at its front.
                if (!settle(page, ws, pass, budget, restored)) {
                    keptWalks[ws] = pass
                    return pass.moved
                }
                page.nextCursor
            }
            if (next == null) {
                keptWalks.remove(ws)
                whileOpen { looks.ended(ws, pass.head, pass.moved) }
                return pass.moved
            }
            pass.after = next
        }
        keptWalks[ws] = pass
    } catch (refused: KeptUnjudged) {
        // Refused by the judge: it would be again. Nothing is decided, and it isn't asked for until the drive changes.
        keptWalks.remove(ws)
        whileOpen { looks.ended(ws, said.head, moved = false) }
    } catch (passing: KeptPassing) {
        // Passes by itself: nothing is decided, and the page is asked for again after the rest.
        keptWalks.remove(ws)
        whileOpen { looks.again(ws); looks.ended(ws, said.head, moved = false) }
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) throw error
        // No longer this device's to look at, or a server without it: nothing until its feed says so again. No answer, or too
        // many questions (429): the next sync goes on from the page this one was at.
        if (error is NotServed) { keptWalks.remove(ws); keptSaid.computeIfPresent(ws) { _, now -> now.copy(kept = false) } } else keptWalks[ws] = pass
    }
    return pass.moved
}

/*
 * One of the pages of what is kept or replaced, refused by the server itself: that this isn't the account's to see (what anyone who
 * doesn't manage a family is told), that there is nothing of that name, or that it has no such route. Each in its own words, with
 * its code. Made of a page's refusal alone: the same said of one item, a key change of it say, is no word on the rest.
 */
internal class NotServed(refusal: Exception) : Exception(refusal.message, refusal) {
    companion object {
        fun asking(page: () -> String): String = try { page() } catch (refusal: NotFound) {
            throw if (refusal.said) NotServed(refusal) else refusal
        } catch (refusal: ApiError) {
            throw if (refusal.notServed) NotServed(refusal) else refusal
        }
    }
}

/* Nothing is written down for an account that left the phone meanwhile. */
internal fun Vault.whileOpen(write: () -> Unit) = synchronized(familyCopiesLock) { if (!closed) runCatching(write) }

/* What a page's verdicts ask for, done: false when the pass has put as many right as it may. */
private fun Vault.settle(page: KeptPage, ws: String, pass: KeptWalk, budget: KeptBudget, restored: (RestoredItem) -> Unit): Boolean {
    // Tried as it is, and nothing came of it: not again for now, so it never holds up the others.
    val left = keptLooks.left(ws)
    val verdicts = page.judged.verdicts().filterNot {
        val id = it.id.lowercase()
        (it.answer is KeptAnswer.Repair || (it.answer as? KeptAnswer.Wait)?.reason == KeptWait.ALONE) &&
            (id in pass.tried || left[id]?.let { stamp -> stamp == page.stamp(it.id) } == true)
    }
    /* Each to be looked at by itself; `alone` where this device's tries ran out, so the page has all there is on it. */
    val again = ArrayList<Pair<KeptVerdict, Boolean>>()
    for (verdict in verdicts) if ((verdict.answer as? KeptAnswer.Wait)?.reason == KeptWait.ALONE) again.add(verdict to true)
    val right = verdicts.filter { it.answer is KeptAnswer.Confirm }
    if (right.isNotEmpty()) {
        val reasons = confirm(right, ws).toMap()
        if (reasons.containsValue(null)) pass.moved = true
        for (verdict in right) if (reasons[verdict.id] == "stale") again.add(verdict to false)
    }
    // Another device's key change, or this one's the app's end cut short: walked to its end first, as any device may.
    if (verdicts.any { (it.answer as? KeptAnswer.Wait)?.reason == KeptWait.KEY_CHANGE }) {
        if (finishRunningChange(ws)) pass.moved = true else whileOpen { keptLooks.again(ws) }
    }
    for (verdict in verdicts) if (verdict.answer is KeptAnswer.Repair) {
        if (budget.spent) return false
        budget.repairs++
        pass.tried.add(verdict.id.lowercase())
        when (repair(verdict, page, ws, restored)) {
            Repaired.DONE -> pass.moved = true
            Repaired.LOOK -> { pass.moved = true; again.add(verdict to false) }
            Repaired.CHANGED -> again.add(verdict to false)
            Repaired.LEFT -> {}
        }
    }
    for ((verdict, alone) in again) {
        if (budget.spent) return false
        // Built here, one at a time: a page of 200 items has 200 of them.
        val own = if (alone) page.of(verdict.id) else null
        pass.tried.add(verdict.id.lowercase())
        try {
            if (settleAlone(verdict, own, page.stamp(verdict.id), ws, budget, restored)) pass.moved = true
        } catch (_: KeptSpent) {
            // Its turn wasn't over.
            pass.tried.remove(verdict.id.lowercase())
            pass.moved = true
            return false
        } catch (error: Exception) {
            // Nor when its confirmation got no answer: the pass ends there, and the next asks again.
            pass.tried.remove(verdict.id.lowercase())
            throw error
        }
    }
    return true
}

/* One item by itself, read again as it is now: a few times while it goes on changing. Whether anything of it moved, or may soon. */
private fun Vault.settleAlone(asked: KeptVerdict, own: String?, stamp: ULong, ws: String, budget: KeptBudget, restored: (RestoredItem) -> Unit): Boolean {
    var moved = false
    var last: ULong? = null
    repeat(KEPT_TRIES) { tried ->
        if (budget.spent) throw KeptSpent()
        budget.alone++
        val read = try { keptPage(ws, item = asked.id, own = own.takeIf { tried == 0 }) } catch (error: Exception) {
            setAside(asked.id, stamp, error, ws)
            return moved
        }
        read.use { page ->
            val verdict = page.judged.verdicts().firstOrNull() ?: return moved
            when (verdict.answer) {
                is KeptAnswer.Confirm -> {
                    val (_, reason) = confirm(listOf(verdict), ws).firstOrNull() ?: return moved
                    if (reason == null) return true
                    if (reason != "stale") return moved
                }
                is KeptAnswer.Repair -> {
                    if (budget.repairs >= KEPT_REPAIRS) throw KeptSpent()
                    budget.repairs++
                    when (repair(verdict, page, ws, restored)) {
                        Repaired.DONE -> return true
                        Repaired.LOOK -> moved = true
                        Repaired.CHANGED -> {
                            // Refused as changed and not changed: something here, not the item, and no reason to ask again at once.
                            if (last == verdict.changeSeq) {
                                whileOpen { keptLooks.leave(ws, verdict.id, page.stamp(verdict.id), KeptLooks.A_WHILE); keptLooks.again(ws) }
                                return moved
                            }
                            last = verdict.changeSeq
                        }
                        Repaired.LEFT -> return moved
                    }
                }
                else -> {
                    // Its folder is put right with the rest of them, and the change to it frees this one. Till then, or for a while,
                    // it is left, so items under a folder nothing can put right don't take up every pass.
                    val waits = (verdict.answer as? KeptAnswer.Wait)?.reason
                    if (waits == KeptWait.FOLDER) { whileOpen { keptLooks.leave(ws, verdict.id, page.stamp(verdict.id), KeptLooks.A_WHILE) }; return moved }
                    // It ends without touching the item.
                    if (waits == KeptWait.KEY_CHANGE) {
                        whileOpen { keptLooks.leave(ws, verdict.id, page.stamp(verdict.id), KeptLooks.A_WHILE); keptLooks.again(ws) }
                        return moved
                    }
                    // As much work as it was, and nothing to be done about it.
                    whileOpen { keptLooks.leave(ws, verdict.id, page.stamp(verdict.id), KeptLooks.SET_ASIDE) }
                    return moved
                }
            }
        }
    }
    // Still changing: the next look is soon.
    return true
}

/*
 * What went wrong with one item is that item's, and the rest goes on. Refused by the server as it stands, it would be again:
 * it is set aside until it changes, or for some hours. A key change running, or whatever the core or this vault refuses (a
 * folder not open yet, a family it can't write to just then), says nothing of the item and passes by itself: nothing is
 * remembered, and another look is due. The core refusing the item's own page is left for a while, as each such page is read
 * from the server and counts to the pass's limit. Thrown on only what every other would meet too (no answer, the session over,
 * too many questions, a folder this device may not write now), and the item is then set aside for a while, so no pass ends at
 * the same one again and again.
 */
private fun Vault.setAside(id: String, stamp: ULong, error: Exception, ws: String) {
    error.rethrowIfCancelled()
    val refused = error is KeptUnjudged || error is NotServed || error is NotFound || (error is ApiError && error.code != "rotating")
    whileOpen {
        if (endsPass(error) || unanswered(error) || error is KeptPassing) keptLooks.leave(ws, id, stamp, KeptLooks.A_WHILE)
        else if (refused) keptLooks.leave(ws, id, stamp, KeptLooks.SET_ASIDE)
        else keptLooks.again(ws)
    }
    if (endsPass(error)) throw error
    familyTarget(ws)
}

/* No connection, the session over, or too many questions. A server error or a reply that doesn't read may be one item's alone. */
internal fun endsPass(error: Exception) = error is NotAuthenticated || error is Unreachable || error is NotCaughtUp || error is java.io.IOException ||
    (error is ApiError && error.status == 429)

/* A page of what is kept, read and judged with nothing held: opening everything on it can take a second, and an item by itself ten. */
internal fun Vault.keptPage(ws: String, after: String? = null, item: String? = null, own: String? = null): KeptPage {
    if (closed) throw SessionEnded()
    val family = isFamilyWorkspace(ws)
    // Not checked yet, or its keys on the move: for later, and no verdict of the judge's.
    val key = if (family) { familyTarget(ws); null } else {
        val own = loadWorkspace()
        if (!own.workspaceId.equals(ws, ignoreCase = true)) throw NotCaughtUp(NotFound("This drive isn’t open here any more."))
        KeptWorkspaceKey(own.grant?.grant?.workspaceKeyVersion ?: own.root?.parentKeyEpoch ?: 1uL, workspaceKeyBytes() ?: throw Unreachable())
    }
    val body = own ?: NotServed.asking { api.kept(ws, after, item) }
    // Signed out, or another account's by now: nothing of the answer is opened.
    if (closed) throw SessionEnded()
    val json = try { JSONObject(body) } catch (refused: org.json.JSONException) { throw KeptUnjudged(refused) }
    return try {
        KeptPage(body, json, if (key != null) judgeKept(ws, listOf(key), body) else areaLedger.judgeKept(ws, body, null))
    } catch (refused: CoreException) {
        // The judge's own refusal of the page would be again; anything else while judging (a family's keys changing) passes.
        throw if (refused.message.orEmpty().contains(keptPageRefusal())) KeptUnjudged(refused) else KeptPassing(refused)
    }
}

/* These items' present keys and names are the ones they should have: what is kept of them can go. Each with why not, or null. */
private fun Vault.confirm(verdicts: List<KeptVerdict>, ws: String): List<Pair<String, String?>> {
    // Decided as a family's write is, without this vault's turns: nothing here is wrapped, and the server takes only what is as it was judged.
    return com.hushos.app.data.vault.writing {
        familyTarget(ws)
        try { api.confirmKept(ws, verdicts.map { it.id to it.changeSeq }) } catch (error: ApiError) {
            // No answer that says anything (a busy or failing server, too many questions, not this device's to ask): the pass
            // ends there, and the drive isn't taken for dealt with.
            if (error.status in listOf(0, 403, 404, 408, 429, 501) || error.status >= 500) throw error
            // Not for any one of them to answer for: they stay kept, the rest goes on, and the drive is looked at again.
            whileOpen { keptLooks.again(ws) }
            emptyList()
        }
    }
}

private enum class Repaired {
    /* Put right, its new keys included or owed. */
    DONE,
    /* Its name is back: looked at once more, and confirmed. */
    LOOK,
    /* It changed since it was judged. */
    CHANGED,
    /* Not now. */
    LEFT,
}

private fun Vault.repair(verdict: KeptVerdict, page: KeptPage, ws: String, restored: (RestoredItem) -> Unit): Repaired {
    val todo = verdict.answer as KeptAnswer.Repair
    val item = page.items.firstOrNull { it.node.id == verdict.id }?.takeIf { it.node.workspaceId.equals(ws, ignoreCase = true) } ?: return Repaired.LEFT
    val stamp = page.stamp(verdict.id)
    fun left(): Repaired {
        whileOpen { keptLooks.leave(ws, verdict.id, stamp, KeptLooks.SET_ASIDE) }
        return Repaired.LEFT
    }
    // In a folder that is set aside: nothing in it changes keys before the folder does, and that takes this one along.
    if (page.inFrozen(verdict.id)) return left()
    // Set aside itself, and it opens after all: its new keys come from a change begun for that.
    val thawing = page.isFrozen(verdict.id)
    val newKeys = todo.newKeys
    // Nothing is sealed in an item set aside: the change that gives it new keys puts its name back.
    val inChange = thawing && newKeys && todo.name != null
    val alone = todo.name.takeIf { !inChange }
    // With no key put back, or a name to come, only the key change makes it whole: said once that is done.
    val whole = !inChange && todo.key?.back ?: true
    val family = isFamilyWorkspace(ws)
    val putsBack = todo.key?.back == true || alone != null
    val pending = PendingRotations.of(context)
    // Owed from before anything goes out, as a stopped share's is, so the app's end after it leaves the change to the next opening.
    val owed = if (newKeys && !family && pending.entry(ws, item.node.id) == null) runCatching { pending.add(ws, item.node.id) }.getOrNull() else null
    var node = item.node
    if (putsBack) {
        var landed = false
        val heard = { if (whole) restored(RestoredItem(ws, item.node.id, todo.by)) }
        try {
            writing {
                familyTarget(ws)
                todo.key?.takeIf { it.back }?.let { node = putBack(node, it, page, ws); landed = true }
                alone?.let { node = nameBack(it, item, node, page.judged.nameOf(verdict.id), ws); landed = true }
            }
        } catch (error: Exception) {
            if (landed) heard()
            // Sent and unanswered, it may be back: its new keys stay owed. Refused, it isn't.
            else if (owed != null && !unanswered(error)) runCatching { pending.remove(ws, item.node.id, owed) }
            error.rethrowIfCancelled()
            if (error is ApiError && error.status == 409 && error.code == "stale") return Repaired.CHANGED
            setAside(verdict.id, stamp, error, ws)
            return Repaired.LEFT
        }
        heard()
    }
    if (!newKeys) return if (putsBack) Repaired.LOOK else left()
    // Not one the change ended by setting aside, whose name is as it was.
    val rekeyed = try {
        if (!family) !rekey(RekeyTop(node, thawing || node.frozen)).aside else when (rekeyFamilyItem(ws, item.node.id, thawing)) {
            Rekey.REKEYED -> true
            Rekey.TOP, Rekey.ASIDE -> false
            // After the one that runs.
            Rekey.BUSY, Rekey.WAITS -> { whileOpen { keptLooks.again(ws) }; return if (putsBack) Repaired.DONE else Repaired.LEFT }
        }
    } catch (error: Exception) {
        setAside(verdict.id, stamp, error, ws)
        if (family) return if (putsBack) Repaired.DONE else Repaired.LEFT
        false
    }
    if (rekeyed && !whole && (putsBack || inChange)) restored(RestoredItem(ws, item.node.id, todo.by))
    if (rekeyed || putsBack) return Repaired.DONE
    // Its keys are still to change: an owed one at its own pace (finishRotations), and looked at again here in some hours.
    return left()
}

/*
 * The right key back, by an ordinary move: under the folder the item is in, or, when that one never opens, the top one: a
 * folder it was in before may be shared with other people by now. It names the row the present key was found wrong in, and
 * never says it is the same key. The row as the server has it then.
 */
private fun Vault.putBack(node: NodeView, key: KeptKeyRepair, page: KeptPage, ws: String): NodeView {
    val changed = ApiError(409, "This item changed. Refresh and try again.", "stale")
    val parent = folderNow((if (key.out) page.top else node.parentId)?.takeIf { it != node.id } ?: throw changed, ws)
    val envelope = if (isFamilyWorkspace(ws)) {
        requireGuardKept(ws)
        FamilyKeyLocks.hold(ws) { areaLedger.putBackKept(ws, page.judged, node.id, parent.id, parent.node.keyEpoch) }
    } else {
        page.judged.putBack(node.id, parent.id, nodes.key(parent) ?: throw changed, parent.node.keyEpoch)
    }
    sendingIntoFamily(ws)
    val moved = api.move(node.id, ws, parent.id, DriveApi.Rewrapped(parent.node.keyEpoch, base64urlEncode(envelope), node.keyEpoch, changeSeq = node.changeSeq))
    // Another item's row would let go of what is held of that one.
    checkWritten(moved, node.workspaceId, node.id)
    return moved.also { takeAgain(it, node) }
}

/* A folder as the server has it now, opened with the folders above it and nothing it holds. */
private fun Vault.folderNow(id: String, ws: String): Opened {
    val page = api.children(id, ws, null)
    if (page.folder.id != id || !page.folder.workspaceId.equals(ws, ignoreCase = true)) throw ApiError(502, "HushOS answered with a different folder.")
    for (above in page.ancestors) runCatching { open(above, replace = true) }
    return open(page.folder, replace = true)
}

/*
 * A row this device just wrote a kept key or name back into, opened afresh: what was held of it was another key's, at the
 * same epoch. What it holds waits for the next sync, which opens it again under its folder's key.
 */
private fun Vault.takeAgain(node: NodeView, was: NodeView) {
    // A row read since the server answered (a sync, another device's change) stays, with its key: `open` leaves a newer one be.
    val row = if (node.currentVersion != null || node.kind != "file") node else node.copy(currentVersion = was.versionInFull())
    if (runCatching { open(row, replace = true) }.isFailure) synchronized(familyCopiesLock) {
        if (nodes.row(row.workspaceId, row.id)?.node?.let(row::olderThan) != true) {
            nodes.forget(row.workspaceId, row.id)
            nodes.dropKey(row.workspaceId, row.id)
        }
    }
    foldersChanged(listOf(was.parentId, node.parentId))
}

/* A former name back, by an ordinary rename under the key `node` has now, signed by what its record was: never vouched for as this person's own. */
private fun Vault.nameBack(version: ULong, item: KeptPage.Item, node: NodeView, metadata: NodeMetadata?, ws: String): NodeView {
    if (metadata == null) throw ApiError(409, "This item changed. Refresh and try again.", "stale")
    val family = isFamilyWorkspace(ws)
    node.parentId?.let { if (nodes.row(ws, it)?.node?.keyEpoch != node.parentKeyEpoch) folderNow(it, ws) }
    val key = if (family) {
        openByLedger(node, afreshFor = item.node)
        areaLedger.writableNodeKey(ws, node.id)?.key ?: throw ApiError(409, "This item changed. Refresh and try again.", "stale")
    } else {
        nodeOpen(NodeKeyContext(ws, node.id, node.parentId ?: ws, node.parentKeyEpoch, node.keyEpoch), parentKeyFor(node), base64urlDecode(node.keyEnvelope))
    }
    val source = item.named(version)
    val prior = if (family) familyKeyChangePrior(FamilySync.metadataRecord(source), ws) else unjudgedPrior(source) ?: namePrior(source)
    val next = node.metadataVersion + 1uL
    val sealed = metadataSeal(MetadataContext(ws, node.id, next), key, metadata)
    val signature = signMetadata(ws, node.id, if (node.isFolder) NodeKind.FOLDER else NodeKind.FILE, next, sealed, prior)
    sendingIntoFamily(ws)
    val renamed = api.rename(node.id, ws, node.metadataVersion, node.keyEpoch, base64urlEncode(sealed), signature, node.changeSeq)
    checkWritten(renamed, item.node.workspaceId, item.node.id)
    return renamed.also { takeAgain(it, item.node) }
}

/* A key change running in the drive that an item waits for, whoever began it, walked to its end. Whether it was. */
private fun Vault.finishRunningChange(ws: String): Boolean {
    // A family's top folder changes keys with its member list, walked after each check; an item's, by its managers, then too.
    if (isFamilyWorkspace(ws)) return false
    val (nodeId, _) = api.runningRotation(ws) ?: return false
    return try { finishRunning(nodeId) } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (endsPass(error)) throw error
        false
    }
}

/* Something of a key change didn't open, and what is kept that may open it hasn't been read: read outside its turn (`KeptSpares.load`), and the change goes on. */
internal class KeptWanted : Exception()

/*
 * What a key change opens with when an item's own keys don't. A device that still held a swapped key wrote under it, and only
 * the kept copy opens that, so nothing in an item is called broken before each was tried (docs/drive-design.md, "Envelopes
 * kept after a move or a rename"): what is kept in the drive, read once for a change when the first thing in it doesn't open,
 * and past the pages that covers, the item's own page and its folder's. A link's end is for good, so before one the item's own page is
 * always read, whatever the drive's feed said of anything being kept.
 *
 * Read never inside the change's turn: judging a page can take seconds. Only its keys stay, wiped as this closes.
 */
internal class KeptSpares : AutoCloseable {
    private var drive: List<KeptKeys>? = null
    /* Every page of the drive's was read, and judged to its end, so no item's own has more. */
    private var whole = false
    /*
     * An item as a row of it was, and null for one whose row isn't at hand. What was read of it before someone changed it says
     * nothing of what that change replaced.
     */
    private data class Asked(val id: String, val changeSeq: Int?)
    private fun asked(node: NodeView) = Asked(node.id.lowercase(), node.changeSeq)
    private fun asked(id: String) = Asked(id.lowercase(), null)
    /* By item, once its own page was read: null where nothing is kept of it, or nothing this device may read or judge. */
    private val own = HashMap<Asked, KeptKeys?>()
    private var wantsDrive = false
    private val wantsOwn = LinkedHashSet<Asked>()

    /* Asked for since the last `load`. */
    val wanted get() = wantsDrive || wantsOwn.isNotEmpty()

    /* What may open `node`, which doesn't by itself; null when it has to be read first. */
    fun around(node: NodeView): List<KeptKeys>? {
        val pages = drive ?: run { wantsDrive = true; return null }
        val folder = node.parentId?.let { asked(it) }
        return if (whole) read(asked(node), folder) + pages else pagesOf(asked(node), folder)
    }

    /* The item's own page first, and what else was read; null when that page has to be read first. */
    fun of(node: NodeView): List<KeptKeys>? = pagesOf(asked(node))

    private fun pagesOf(vararg asked: Asked?): List<KeptKeys>? {
        val items = asked.filterNotNull()
        val unread = items.filter { it !in own }
        if (unread.isNotEmpty()) { wantsOwn.addAll(unread); return null }
        return read(*asked) + drive.orEmpty()
    }

    /* What was read of these by themselves, as they are first: judged with the larger allowance, so it can hold a key the drive's pages don't. */
    private fun read(vararg asked: Asked?): List<KeptKeys> = asked.filterNotNull().flatMap { item ->
        own.entries.filter { it.key.id == item.id }.sortedBy { it.key != item }.mapNotNull { it.value }
    }

    fun load(vault: Vault, workspaceId: String, root: String) {
        val ws = workspaceId.lowercase()
        if (wantsDrive && drive == null) {
            // The change's own top first, alone, with the judge's larger allowance.
            readOwn(vault, ws, asked(root))
            val found = ArrayList<KeptKeys>()
            try {
                var after: String? = null
                // A page of several items the judge had too few tries for says so of each: one of them may have a key left on it.
                var judged = true
                for (n in 0 until MOST) {
                    val page = readPage(vault, ws, after = after)
                    found.add(page.judged)
                    judged = judged && page.judged.verdicts().none { (it.answer as? KeptAnswer.Wait)?.reason == KeptWait.ALONE }
                    after = page.nextCursor
                    if (after == null) { whole = judged; break }
                }
            } catch (error: Exception) {
                if (!nothingThere(error)) { found.forEach { it.close() }; throw error }
                // Not to be read at all: no item's own page is either.
                if (error !is KeptUnjudged) whole = true
            }
            drive = found
        }
        // Some at a time: what they open goes out before more is asked for, and the walk asks again for the rest.
        for (item in wantsOwn.take(AT_ONCE)) readOwn(vault, ws, item)
        wantsDrive = false
        wantsOwn.clear()
    }

    private fun readOwn(vault: Vault, ws: String, item: Asked) {
        if (item in own) return
        own[item] = try { readPage(vault, ws, item = item.id).judged } catch (error: Exception) { if (nothingThere(error)) null else throw error }
    }

    /* A page, after a rest where too many were asked for in a minute: what was read before it stays, so the walk gets through however many there are. */
    private fun readPage(vault: Vault, ws: String, after: String? = null, item: String? = null): KeptPage {
        repeat(RESTS) {
            try { return vault.keptPage(ws, after, item) } catch (error: ApiError) { if (error.status != 429) throw error }
            Thread.sleep(vault.keptRest)
        }
        return vault.keptPage(ws, after, item)
    }

    /* Nothing more to try: not this account's to read (a family's member), a server without it, or an answer the judge refuses. */
    private fun nothingThere(error: Exception) = error is KeptUnjudged || error is NotServed

    override fun close() {
        drive?.forEach { it.close() }
        own.values.forEach { it?.close() }
    }

    companion object {
        private const val MOST = 25
        /* The items read by themselves between two batches; the server answers 120 such questions a minute. */
        private const val AT_ONCE = 40
        /* With `keptRest`, longer than the minute the server counts in. */
        private const val RESTS = 8
    }
}

/* The first of them that `open` gets an answer from. */
internal fun <T : Any> List<KeptKeys>.firstOpening(open: (KeptKeys) -> T): T? =
    firstNotNullOfOrNull { kept -> try { open(kept) } catch (_: CoreException) { null } }
