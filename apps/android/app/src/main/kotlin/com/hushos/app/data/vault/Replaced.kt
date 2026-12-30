package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotCaughtUp
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.GroupsApiError
import com.hushos.app.data.families.Rekey
import com.hushos.app.data.families.WalkStopped
import com.hushos.app.data.families.rekeyFamilyItem
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.trust.GuardUnreadable
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.core.AreaLedger
import com.hushos.core.AskedFile
import com.hushos.core.FileSaid
import com.hushos.core.FileStep
import com.hushos.core.GroupWriter
import com.hushos.core.IdentityKeys
import com.hushos.core.ItemAt
import com.hushos.core.RecordReader
import com.hushos.core.ReplacedAnswer
import com.hushos.core.ReplacedDue
import com.hushos.core.ReplacedLook
import com.hushos.core.ReplacedVerdict
import com.hushos.core.ReplacedWait
import com.hushos.core.replacedPageOf
import com.hushos.core.replacedTargets
import org.json.JSONException
import org.json.JSONObject

/*
 * What a member's batch of a key change replaced in a family folder, which the server keeps until the device of someone who
 * manages the family has compared it (docs/drive-design.md; ReplacedPage in packages/drive/src/api.ts, and the web's pass in
 * packages/drive/src/replaced.ts). Records that are the same are confirmed. An item where one isn't gets it back in a key change,
 * then is compared once more. The core compares, holds what goes back, and seals it (`AreaLedger.judgeReplaced`); here is what
 * is asked, read and sent. The iPhone's twin is Vault+Replaced.swift.
 *
 * Run by the app after what moves and renames left (Kept.kt), and as that is: a bounded pass, taken up again where it stopped.
 * The server keeps every row until an item is confirmed.
 */

/* What the family's sync knows that a comparison needs: who may have written what is there, and the keys this account has or had, its present identity first. */
internal class ReplacedGround(val groupId: String, val reader: RecordReader, val writers: List<GroupWriter>, val identities: List<IdentityKeys>) {
    /* What this device can open and judge in the folder: another than before, and everything left is worth another look. */
    fun reach(workspaceId: String, ledger: AreaLedger): String = ledger.replacedReachBy(workspaceId, identities.first().keyVersion, writers)
}

/* Where the next pass goes on from: a page, or the first one. */
internal class ReplacedWalk(val after: String?)

/* A page as the server sent it, beside its rows. */
internal class ReplacedPage(val text: String) {
    val items: List<NodeView>
    val above: List<NodeView>
    val next: String?
    private val places: KeptPlaces

    init {
        try {
            val json = JSONObject(text)
            fun rows(list: String) = json.getJSONArray(list).let { rows -> (0 until rows.length()).map { NodeView.from(rows.getJSONObject(it).getJSONObject("node")) } }
            items = rows("items")
            above = rows("above")
            next = if (json.isNull("nextCursor")) null else json.getString("nextCursor")
        } catch (refused: JSONException) { throw KeptUnjudged(refused) }
        places = KeptPlaces(above + items)
    }

    fun stamp(id: String): ULong = places.stamp(id)

    /* The page for these of its items alone. */
    fun only(ids: List<String>) = ReplacedPage(replacedPageOf(text, ids) ?: throw KeptUnjudged(JSONException("no page")))
}

/* What one pass takes on. A folder has any number of files, and reading them all at once, or changing the keys of each by itself, would hold up everybody in it. */
private const val REPLACED_PAGES = 10
private const val REPLACED_ALONE = 100
/* The most key changes of one pass: with more due, those in one folder are one change, the folder's. */
private const val REPLACED_CHANGES = 25
/* The most of the stored files it reads to tell two records apart, at a chunk each at the most. */
private const val REPLACED_BYTES = 268_435_456uL
private const val REPLACED_CHUNK = 8_388_608uL
/*
 * How often one item is put right here before it is left as it is: a record replaced again and again would keep this phone at it
 * for as long as that goes on. A time nobody answered isn't one of them, nor one that found another key change running, nor one this
 * phone's own guard held back.
 */
private const val REPLACED_REPAIRS = 3
private const val REPLACED_ASKED = 200

internal val Vault.replacedLooks get() = KeptLooks(java.io.File(context.filesDir, KeptLooks.REPLACED_FILE), keptNow)

/* One pass, as far as it is. `known`: items earlier looks could do nothing about, each with the newest change number among it and the folders above it then. */
private class Comparison(val ws: String, val ground: ReplacedGround, val known: Map<String, ULong>) {
    class Due(val within: String?, val by: String?)

    /* The same of this one, and those to look at again. */
    val left = HashMap<String, ULong>()
    val later = HashSet<String>()
    val due = HashMap<String, Due>()
    /* Every item and folder a page had, for the one whose keys are changed. */
    val nodes = HashMap<String, NodeView>()
    var bytes = 0uL
    var alone = 0
    /* Files are left for the next pass, which begins with this page again; or until they cost nothing to fetch. */
    var filesLeft = false
    var costly = false
    /* The store couldn't be reached, or another key change runs: another look is due though nothing in the folder changes. */
    var retry = false
    var more = false
    var moved = false

    /* `stamp`: until it changes; without one, for another look. */
    fun leave(id: String, stamp: ULong?) {
        due.remove(id)
        if (stamp == null) { left.remove(id); later.add(id) } else { left[id] = stamp; later.remove(id) }
    }

    fun isLeft(id: String) = id in left || id in later

    fun isIn(id: String, folder: String): Boolean {
        val seen = HashSet<String>()
        var at = nodes[id]?.parentId
        while (at != null && seen.add(at)) {
            if (at == folder) return true
            at = nodes[at]?.parentId
        }
        return false
    }
}

/* Whether what key changes replaced in a family folder is to be looked at now. */
internal fun Vault.replacedDue(ws: String, said: KeptSaid): Boolean {
    if (!said.replaced || !isFamilyWorkspace(ws)) return false
    // Only files are left there, and they still cost the person something to fetch.
    if (replacedCostly[ws] == said.head && filesCost()) return false
    // Nothing could go back, and a look would read the pages and the stored files for nothing: once the guard is stored.
    if (heldByGuardLeft(ws)) return false
    if (replacedWalks.containsKey(ws)) return true
    if (replacedLooks.rests(ws)) return false
    if (replacedLooks.due(ws, said.head)) return true
    // With more keys here, somebody's this device didn't know, or another member list, what was out of reach may not be.
    // The server is asked whom to trust for that, and every sync comes by here: no oftener than a look.
    val now = keptNow()
    if (replacedProbed[ws]?.let { now - it in 0 until KeptLooks.LONG_REST } == true) return false
    val due = runCatching { familyJudge?.replacedGround(ws)?.reach(ws, areaLedger) }.getOrNull()?.let { replacedLooks.due(ws, said.head, it) } == true
    return due.also { if (!it) replacedProbed[ws] = now }
}

/* One pass over a family folder; whether it changed anything. `restored` hears of each item put right. */
internal fun Vault.checkReplaced(ws: String, restored: (RestoredItem) -> Unit): Boolean {
    val said = keptSaid[ws]?.takeIf { replacedDue(ws, it) } ?: return false
    val judge = familyJudge ?: return false
    val looks = replacedLooks
    var pass: Comparison? = null
    try {
        val ground = judge.replacedGround(ws)
        val reach = ground.reach(ws, areaLedger)
        whileOpen { looks.reaches(ws, reach) }
        val now = Comparison(ws, ground, looks.left(ws)).also { pass = it }
        val from = replacedWalks[ws]?.after
        var next = comparePages(from, now)
        if (putBack(now, restored)) next = from
        // Nothing to go on with at once then.
        if (now.retry) whileOpen { looks.again(ws) }
        if (now.costly) replacedCostly[ws] = said.head else replacedCostly.remove(ws)
        whileOpen { looks.leave(ws, now.left) }
        if (now.more && !now.retry) replacedWalks[ws] = ReplacedWalk(next) else {
            replacedWalks.remove(ws)
            whileOpen { looks.ended(ws, said.head, now.moved || now.costly) }
        }
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) throw error
        // No longer this device's to see, or a server from before it: nothing until its feed says so again.
        if (error is NotServed) { replacedWalks.remove(ws); keptSaid.computeIfPresent(ws) { _, held -> held.copy(replaced = false) } }
        // No answer or too many questions: the next sync tries again. Else nothing was decided, and it is tried again after a rest.
        else if (!endsPass(error) && !FamilySync.transient(error)) {
            replacedWalks.remove(ws)
            whileOpen { looks.again(ws); looks.ended(ws, said.head, moved = false) }
        }
    }
    return pass?.moved == true
}

/* Page after page; where the next pass goes on. */
private fun Vault.comparePages(from: String?, pass: Comparison): String? {
    var after = from
    for (count in 1..REPLACED_PAGES) {
        // Changed by someone meanwhile: judged once more from what is there now.
        val first = replacedPage(pass.ws, after = after)
        if (compare(first, pass)) compare(replacedPage(pass.ws, after = after), pass)
        if (pass.filesLeft) break
        after = first.next ?: return null
    }
    pass.more = true
    return after
}

private fun Vault.replacedPage(ws: String, after: String? = null, items: List<String>? = null): ReplacedPage {
    if (closed) throw SessionEnded()
    val body = NotServed.asking { if (items != null) api.replaced(ws, items) else api.replaced(ws, after) }
    // Signed out, or another account's by now: nothing of the answer is opened.
    if (closed) throw SessionEnded()
    return ReplacedPage(body)
}

private fun Vault.judge(page: ReplacedPage, ground: ReplacedGround, ws: String, changing: Boolean): List<ReplacedLook> =
    areaLedger.judgeReplaced(ground.groupId, ws, ground.reader, ground.writers, ground.identities, page.text, changing, null, null)

private class FilesAsked(val id: String, val changeSeq: ULong, val files: List<AskedFile>) {
    val weight = files.fold(0uL) { sum, file -> sum + minOf(file.size, REPLACED_CHUNK) }
}

/*
 * One page: what is the same is confirmed, and what isn't is due. True when an item on it changed meanwhile. `after`: the key
 * change that was to put these right is made.
 */
private fun Vault.compare(whole: ReplacedPage, pass: Comparison, after: Boolean = false): Boolean {
    for (row in whole.above + whole.items) pass.nodes[row.id] = row
    val new = whole.items.map { it.id }.filter { id ->
        (pass.known[id.lowercase()] != whole.stamp(id)).also { if (!it) pass.leave(id, whole.stamp(id)) }
    }
    if (new.isEmpty()) return false
    val page = if (new.size == whole.items.size) whole else whole.only(new)
    val looks = try { judge(page, pass.ground, pass.ws, changing = false) } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (closed) throw SessionEnded()
        // The folder isn't open here yet, or the page can't be judged: nothing is decided.
        for (id in new) pass.leave(id, null)
        return false
    }
    val verdicts = looks.mapNotNull { (it as? ReplacedLook.Settled)?.verdict }.toMutableList()
    // Most settle for next to nothing, so those go first.
    for (ask in looks.mapNotNull { look -> (look as? ReplacedLook.Files)?.let { FilesAsked(it.id, it.changeSeq, it.files) } }.sortedBy { it.weight }) {
        val over = pass.bytes > 0uL && pass.bytes + ask.weight > REPLACED_BYTES
        if (over) pass.filesLeft = true
        val costly = filesCost()
        if (costly) pass.costly = true
        // The store couldn't be reached for one: no other is asked until the next look.
        if (over || costly || pass.retry) { pass.leave(ask.id, null); continue }
        pass.bytes += ask.weight
        verdicts.add(askFiles(ask, pass.ws))
    }
    var again = false
    val fine = ArrayList<ItemAt>()
    for (verdict in verdicts) {
        val id = verdict.id
        pass.left.remove(id); pass.later.remove(id); pass.due.remove(id)
        when (val answer = verdict.answer) {
            is ReplacedAnswer.Confirm -> fine.add(ItemAt(id, verdict.changeSeq))
            // Not right after its key change either: once more at the next look, up to a point.
            is ReplacedAnswer.PutBack -> when {
                (replacedTries["${pass.ws}/$id"] ?: 0) >= REPLACED_REPAIRS -> pass.leave(id, whole.stamp(id))
                after -> pass.leave(id, null)
                else -> pass.due[id] = Comparison.Due(answer.within, answer.by)
            }
            is ReplacedAnswer.Wait -> when {
                answer.reason == ReplacedWait.FETCH -> { pass.leave(id, null); pass.retry = true }
                // Too much to try for all of them at once, so each from what is here, by itself.
                answer.reason == ReplacedWait.ALONE && page.items.size > 1 ->
                    if (++pass.alone <= REPLACED_ALONE) again = compare(page.only(listOf(id)), pass, after) || again
                    else { pass.leave(id, null); pass.more = true }
                // Who wrote its name can't be told now, which nothing in the folder says once it can: at the next look, which nothing hurries.
                answer.reason == ReplacedWait.UNCHECKED -> pass.leave(id, null)
                else -> pass.leave(id, whole.stamp(id))
            }
        }
    }
    return confirm(fine, pass) || again
}

/* The stored files of an item, one after the other, until each says which record is its own. */
private fun Vault.askFiles(ask: FilesAsked, ws: String): ReplacedVerdict {
    fun said(file: AskedFile, said: FileSaid) = areaLedger.replacedFile(ws, ask.id, ask.changeSeq, file.versionId, said)
    for (file in ask.files) {
        if (closed) throw SessionEnded()
        try {
            val address = try { api.versionUrl(file.versionId, ws) } catch (error: Exception) {
                if (!isGone(error)) throw error
                said(file, FileSaid.Gone)
                continue
            }
            var step = said(file, FileSaid.Begin)
            while (step is FileStep.Read) {
                val bytes = try { api.range(address, step.range) } catch (error: Exception) { if (isGone(error)) null else throw error }
                if (closed) throw SessionEnded()
                step = said(file, FileSaid.Bytes(bytes))
            }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (closed) throw SessionEnded()
            // Nothing is said of a file that couldn't be read, and nothing of its item is decided.
            break
        }
    }
    return areaLedger.settleReplaced(ws, ask.id, ask.changeSeq)
}

private fun isGone(error: Exception) = error is NotFound || (error is ApiError && error.status in listOf(404, 416))

private fun Vault.confirm(items: List<ItemAt>, pass: Comparison): Boolean {
    var stale = false
    for (some in items.chunked(REPLACED_ASKED)) {
        // Decided as a family's write is, without this vault's turns: nothing here is wrapped, and the server takes only what is as it was judged.
        val results = com.hushos.app.data.vault.writing {
            familyTarget(pass.ws)
            api.confirmReplaced(pass.ws, some)
        }
        if (results.any { it.second == null }) pass.moved = true
        if (results.any { it.second == "stale" }) stale = true
    }
    return stale
}

/* The key changes that put back what is due. True when some are left for the next pass, which begins where this one did. */
private fun Vault.putBack(pass: Comparison, restored: (RestoredItem) -> Unit): Boolean {
    val ws = pass.ws
    val targets = replacedTargets(pass.due.keys.sorted().map { ReplacedDue(it, pass.due.getValue(it).within) }, pass.nodes.mapValues { it.value.parentId }, REPLACED_CHANGES.toUInt())
    var left = false
    for ((made, target) in targets.withIndex()) {
        if (closed) throw SessionEnded()
        if (made == REPLACED_CHANGES) { pass.more = true; left = true; break }
        val under = pass.due.keys.filter { it == target || pass.isIn(it, target) }.sorted()
        fun tried() { for (id in under) replacedTries.merge("$ws/$id", 1, Int::plus) }
        val outcome = try { rekeyFamilyItem(ws, target, thawing = pass.nodes[target]?.frozen == true, repair = true) } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (error is NotAuthenticated || error is NotCaughtUp || endsPass(error) || FamilySync.transient(error) ||
                error is GuardUnsaved || error is GuardUnreadable) throw error
            tried()
            if (error !is WalkStopped) throw error
            Rekey.WAITS
        }
        if (outcome == Rekey.BUSY || outcome == Rekey.WAITS) {
            // One that runs, or can't finish, holds every other up. It can end with nothing changed in the folder, so another look is due either way.
            for (id in under) pass.leave(id, null)
            pass.retry = true
            break
        }
        tried()
        if (outcome == Rekey.TOP) { for (id in under) pass.leave(id, null); continue }
        // Compared once more: what is right now is confirmed, and said to have been put back.
        val before = under.mapNotNull { id -> pass.due[id]?.let { id to it.by } }
        var asking = under
        while (asking.isNotEmpty()) {
            val some = asking.take(REPLACED_ASKED)
            val page = replacedPage(ws, items = some)
            compare(page, pass, after = true)
            // Fewer than were asked for, where there was too much around them all.
            val last = page.next ?: some.last()
            asking = asking.filter { it > last }
        }
        for ((id, by) in before) {
            pass.due.remove(id)
            if (pass.isLeft(id)) continue
            pass.moved = true
            restored(RestoredItem(ws, id, by))
        }
    }
    for (id in pass.due.keys.toList()) if (!pass.isLeft(id)) pass.leave(id, null)
    return left
}

/*
 * Whether a walk goes on with nothing compared: where the server doesn't serve it (`NotServed`: a member's phone finishes a change
 * too), or nothing here can be. After any other answer, or none, the walk is tried again, and so where this phone may not write
 * to the family just then, its guard still being stored. A server that says one of these falsely gains delay and nothing more:
 * what was replaced stays until a manager's device has compared it.
 */
internal fun goesUncompared(error: Exception) = when (error) {
    is NotServed -> true
    is NotFound, is ApiError, is NotAuthenticated, is GroupsApiError, is GuardUnsaved, is GuardUnreadable -> false
    else -> !endsPass(error) && !FamilySync.transient(error)
}

/*
 * In a family's key change: what a member's batch replaced of the items the next look is for goes back first, and then nothing is
 * given up on. Whether they were compared, so that the look is asked for anew.
 */
internal fun Vault.compareFirst(look: WalkLook, checkStop: () -> Unit): Boolean {
    val ws = look.workspaceId
    if (!isFamilyWorkspace(ws)) return false
    val judge = familyJudge ?: return false
    var items = look.walk.askCompared() ?: return false
    while (true) {
        checkStop()
        try {
            val page = replacedPage(ws, items = items)
            val looks = if (page.items.isEmpty()) emptyList() else judge(page, judge.replacedGround(ws), ws, changing = true)
            familyTarget(ws)
            // The folders above as they are now: one that doesn't open may get its own key back.
            val shut = topsFirst(page.above).filter { runCatching { open(it, replace = true) }.isFailure }.map { it.id }
            look.walk.compared(page.text, looks.mapNotNull { (it as? ReplacedLook.Settled)?.verdict }, shut)
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (error is ApiError && error.status == 429) { lookRest(LOOK_REST_MS); continue }
            if (closed) throw SessionEnded()
            if (!goesUncompared(error)) throw error
            familyTarget(ws)
            // Not this account's to see, a server from before it, or nothing this device can compare: the walk goes on without.
            look.walk.refuseCompared()
            return true
        }
        items = look.walk.askCompared() ?: break
    }
    val step = look.walk.settleCompared()
    if (step.again.isNotEmpty()) giveAgain(step.again, look)
    for (some in step.confirm.chunked(REPLACED_ASKED)) api.confirmReplaced(ws, some)
    return true
}
