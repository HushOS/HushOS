package com.hushos.app.data.families

import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.drive.ShareView
import com.hushos.app.data.drive.ShareFamily
import com.hushos.app.data.trust.GranterKey
import com.hushos.app.data.trust.lineName
import com.hushos.app.data.trust.MountPass
import com.hushos.app.data.trust.trustGranter
import com.hushos.core.IdentityKeys
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.listedKeys
import com.hushos.app.data.vault.familyTarget
import com.hushos.app.data.vault.writableKey
import com.hushos.app.data.vault.writing
import com.hushos.app.data.vault.ownIdentities
import com.hushos.core.CoreException
import com.hushos.core.FamilySharesChecked
import com.hushos.core.FamilySharesMark
import com.hushos.core.SeenList
import com.hushos.core.FamilyEnd
import com.hushos.core.FamilyListEntry
import com.hushos.core.SharingPolicy
import com.hushos.core.SignedShareRecord
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.sharingPolicyValue
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.withLock

/*
 * Sharing from family folders on this phone (docs/family-sharing-design.md; the web worker's familySharesCheck and
 * familySharesSign, packages/drive's share and createLink). A share or link made in a family folder carries a record its
 * maker signs (the core's familyShareRecord), and its digest goes on the folder's sealed list, the `family-shares`
 * workspace document, without which a key change never carries it. This device keeps, per folder, the mark the list's
 * check hands back (a replayed older list is refused against it) and the removals it still owes (so ending one
 * takes it off the list). Every rule is the core's; this file reads, writes and keeps the order.
 */

/* The workspace document that lists a family folder's live shares. */
const val FAMILY_SHARES_KIND = "family-shares"

/* A record as the server takes and serves it beside its share or link. */
internal fun SignedShareRecord.json(): JSONObject =
    JSONObject().put("statement", statement).put("signature", signature).put("granterMlDsaPublicKey", granterMlDsaPublicKey)

/* What a served row says under `key`, or null where that is no text or none: `getString` would make text of anything, null included. */
internal fun JSONObject.said(key: String): String? = (opt(key) as? String)?.ifEmpty { null }

/* A served record, or null for none (or one that isn't whole: the core never carries it then). */
internal fun shareRecordOf(json: JSONObject?): SignedShareRecord? {
    val statement = json?.said("statement") ?: return null
    val signature = json.said("signature") ?: return null
    val mlDsa = json.said("granterMlDsaPublicKey") ?: return null
    return SignedShareRecord(statement, signature, mlDsa)
}

/*
 * What this device keeps of each family folder's list: the mark the core last handed back (whole, with the records it saw
 * listed, which a removal's key change checks a removed person's shares against), what it owes the list (FamilyOwed), and the
 * item key changes it started. In
 * FamilyRecords' folder (`<user>_<workspace>.shares`), so every wipe of the account takes it; written beside and moved
 * over, under the lock family records are written under.
 */
class FamilySharesStore(
    private val folder: File, private val generation: Long = FamilyRecords.generation(),
    /* Whether a folder's family ended for this account, and wasn't accepted again since (FamilySessions.listsEnded). */
    private val ended: (String) -> Boolean = { false },
    private val open: () -> Boolean = { true },
) {
    /*
     * `runs`: item key changes this phone started and hasn't walked to their end (`<node>@<target>`), to resume. `ending`:
     * the item of each share a repair here left off the list, still live, until its manager is told (FamilySharesEnding).
     */
    data class Kept(val mark: FamilySharesMark?, val owed: FamilyOwed = FamilyOwed(), val runs: Set<String> = emptySet(), val ending: List<String> = emptyList())

    private fun file(userId: String, workspaceId: String): File? {
        val ws = workspaceId.lowercase()
        if (!FamilyRecords.valid(userId.lowercase()) || !FamilyRecords.valid(ws)) return null
        return File(folder, "${userId.lowercase()}_$ws.shares")
    }

    /*
     * Whether the session this store was made in lasts (no wipe since, its vault still open), asked under the lock a wipe
     * takes. One that ended changes nothing: a late answer never writes into the wiped folder or the account's next session.
     */
    private fun lasts() = FamilyRecords.sameSince(generation) && open()

    /*
     * The mark's document number (FamilySharesMark.documentVersion) in a file of its own beside the folder's: a build from
     * before it writes the folder's file back as it reads it, and with the number gone this device could no longer tell a list
     * written out of turn from an older copy. Only ever raised. What such a build still costs: its rows may be from a list
     * taken at a later number than this says, so a later list may read as out of turn where it is older, and a manager's
     * device writes it again (never taken as it is).
     */
    private fun numberFile(userId: String, workspaceId: String): File? = file(userId, workspaceId)?.let { File(it.path + "-number") }

    private fun number(userId: String, workspaceId: String): ULong =
        numberFile(userId, workspaceId)?.takeIf { it.exists() }?.let { runCatching { it.readText().trim().toULong() }.getOrNull() } ?: 0uL

    fun read(userId: String, workspaceId: String): Kept = whole(userId, workspaceId) ?: Kept(null)

    /* The same for what a list is signed by (Vault.repairFamilyList): a file that is there and doesn't read throws, never "nothing kept". */
    fun readWhole(userId: String, workspaceId: String): Kept = whole(userId, workspaceId) ?: throw java.io.IOException("not read")

    /* What is kept: nothing where there is no file, and null for one that is there and doesn't read, which nothing here writes over. */
    private fun whole(userId: String, workspaceId: String): Kept? = synchronized(FamilyCopies.LOCK) {
        val file = file(userId, workspaceId)?.takeIf { it.exists() } ?: return Kept(null)
        runCatching { keptIn(JSONObject(file.readText()), userId, workspaceId) }.getOrNull()
    }

    private fun keptIn(json: JSONObject, userId: String, workspaceId: String): Kept {
        val number = number(userId, workspaceId)
        val mark = json.optJSONArray("seen")?.let(::markOf)?.let { if (number > 0uL) it.copy(documentVersion = number) else it }
        fun strings(key: String) = json.optJSONArray(key)?.let { list -> (0 until list.length()).map(list::getString) }.orEmpty()
        val owed = FamilyOwed(strings("pending").mapNotNull(::keptEnd), strings("looks").mapNotNull(FamilyLook::of))
        val runs = json.optJSONArray("runs")?.let { list -> (0 until list.length()).map(list::getString).toSet() }.orEmpty()
        val ending = json.optJSONArray("ending")?.let { list -> (0 until list.length()).map(list::getString) }.orEmpty()
        return Kept(mark, owed, runs, ending)
    }

    private fun write(userId: String, workspaceId: String, now: Kept) {
        if (!lasts()) return
        // Of a family that ended only the mark is kept, whatever answers late.
        val kept = if (ended(workspaceId.lowercase())) Kept(now.mark) else now
        val target = file(userId, workspaceId) ?: return
        val json = JSONObject()
        kept.mark?.let { json.put("seen", seenOf(it)) }
        json.put("pending", JSONArray(kept.owed.ends.map { it.kept }))
        if (kept.owed.looks.isNotEmpty()) json.put("looks", JSONArray(kept.owed.looks.map { it.kept }))
        json.put("runs", JSONArray(kept.runs.sorted()))
        if (kept.ending.isNotEmpty()) json.put("ending", JSONArray(kept.ending))
        folder.mkdirs()
        val next = File(target.path + ".next")
        next.writeText(json.toString())
        if (!next.renameTo(target)) throw java.io.IOException("not moved")
        // After the rows, as the web keeps them: a write cut short between leaves rows without their number, which judge as a
        // mark from before it (shared items wait), never a number ahead of the rows it came with.
        val number = kept.mark?.documentVersion ?: return
        if (number <= number(userId, workspaceId)) return
        val numbered = numberFile(userId, workspaceId) ?: return
        val nextNumber = File(numbered.path + ".next")
        nextNumber.writeText(number.toString())
        if (!nextNumber.renameTo(numbered)) throw java.io.IOException("not moved")
    }

    /* A mark whole, its rows' listed records included (a removal's key change checks a removed person's shares against them). */
    private fun seenOf(mark: FamilySharesMark) = JSONArray(mark.seen.map { row ->
        JSONArray().put(row.rosterVersion.toLong()).put(row.listVersion.toLong()).put(row.digest).apply { row.records?.let { put(JSONArray(it)) } }
    })

    private fun markOf(seen: JSONArray) = FamilySharesMark((0 until seen.length()).mapNotNull { i ->
        val row = seen.optJSONArray(i) ?: return@mapNotNull null
        val records = row.optJSONArray(3)?.let { list -> (0 until list.length()).map(list::getString) }
        SeenList(row.optLong(0).toULong(), row.optLong(1).toULong(), row.optString(2), records)
    })

    private fun heldFile(userId: String, outboxId: String): File? =
        if (FamilyRecords.valid(userId.lowercase()) && FamilyRecords.valid(outboxId.lowercase())) File(folder, "${userId.lowercase()}_${outboxId.lowercase()}.marks") else null

    /*
     * The marks a roster call's rotations hand back for each folder they replace the list of shares in (StagedCall.carries),
     * held with the kept call until it lands (`take`, then keepMark), and dropped with any other end.
     */
    fun hold(userId: String, outboxId: String, marks: Map<String, FamilySharesMark>) = synchronized(FamilyCopies.LOCK) {
        val target = heldFile(userId, outboxId)?.takeIf { lasts() } ?: return@synchronized
        if (marks.isEmpty()) { target.delete(); return@synchronized }
        folder.mkdirs()
        val next = File(target.path + ".next")
        // With each mark's document number, under a key that is no folder (and no array, which is all a build from before it reads).
        val numbers = JSONObject(marks.mapNotNull { (ws, mark) -> mark.documentVersion?.let { ws to it.toLong() } }.toMap())
        next.writeText(JSONObject(marks.mapValues { seenOf(it.value) }).put(HELD_NUMBERS, numbers).toString())
        if (!next.renameTo(target)) throw java.io.IOException("not moved")
    }

    /* The same let go of with a call whose family ended. Throws while they are still there. */
    fun letGo(userId: String, outboxId: String) = synchronized(FamilyCopies.LOCK) {
        val target = heldFile(userId, outboxId)?.takeIf { lasts() } ?: return
        if (!target.delete() && target.exists()) throw java.io.IOException("not deleted")
    }

    fun take(userId: String, outboxId: String): Map<String, FamilySharesMark> = synchronized(FamilyCopies.LOCK) {
        val target = heldFile(userId, outboxId)?.takeIf { lasts() && it.exists() } ?: return@synchronized emptyMap()
        val json = runCatching { JSONObject(target.readText()) }.getOrNull()
        target.delete()
        val numbers = json?.optJSONObject(HELD_NUMBERS)
        json?.let { j -> j.keys().asSequence().mapNotNull { ws -> j.optJSONArray(ws)?.let { seen ->
            ws to markOf(seen).let { mark -> numbers?.optLong(ws, 0L)?.takeIf { it > 0 }?.let { mark.copy(documentVersion = it.toULong()) } ?: mark }
        } }.toMap() }.orEmpty()
    }

    /*
     * The mark an edit, a walk's batch or a roster call handed back, kept as far as it moves the list on: its version and
     * digest, so an older list is refused from then on, and never more records than this phone had seen, once it has (movedMark). Any of
     * them may read the list while someone who left is still on the member list, and what is listed for them then must not
     * pass as seen while they were in. Against what is stored now and merged into it (mergeMarks), under the lock, so a batch
     * answered late never puts the list it read back over a newer one this phone saw meanwhile.
     */
    fun keepMark(userId: String, workspaceId: String, mark: FamilySharesMark) = synchronized(FamilyCopies.LOCK) {
        val kept = whole(userId, workspaceId) ?: return
        write(userId, workspaceId, kept.copy(mark = mergeMarks(kept.mark ?: FamilySharesMark(emptyList()), movedMark(kept.mark, mark))))
    }

    /*
     * A list read while nobody had left unmarked (seeFamilyShares, and nothing else): every record on it counts as seen, also
     * where the mark had moved to that version with fewer.
     */
    fun keepSeen(userId: String, workspaceId: String, row: SeenList, number: ULong? = null) = synchronized(FamilyCopies.LOCK) {
        val kept = whole(userId, workspaceId) ?: return
        // With the number of the document it was read at: the rows and the number go together.
        write(userId, workspaceId, kept.copy(mark = mergeMarks(kept.mark ?: FamilySharesMark(emptyList()), FamilySharesMark(listOf(row), number))))
    }

    /* What was owed before a change and is after it, and whether that is kept: the same as before where it couldn't be. */
    class Pended(val before: FamilyOwed, val after: FamilyOwed, val stored: Boolean)

    /*
     * Changes what is owed the list in one step, each thing kept once (FamilyOwed.once), whoever writes it. A file that is there
     * and doesn't read stays as it is: none is owed by it meanwhile.
     */
    fun pend(userId: String, workspaceId: String, change: (FamilyOwed) -> FamilyOwed): Pended = synchronized(FamilyCopies.LOCK) {
        val kept = whole(userId, workspaceId) ?: return Pended(FamilyOwed(), FamilyOwed(), false)
        val after = change(kept.owed).once()
        val stored = after == kept.owed || (lasts() && runCatching { write(userId, workspaceId, kept.copy(owed = after)) }.isSuccess)
        Pended(kept.owed, if (stored) after else kept.owed, stored)
    }

    /*
     * What is owed from here on, in place of the looks `than`, and the edit that takes it off. With `add`, a share or link just
     * made, which the edit lists: nothing owed for its pair takes the record itself off.
     */
    internal fun owe(userId: String, workspaceId: String, more: FamilyOwed, than: List<FamilyLook> = emptyList(), add: FamilyListEntry? = null): FamilyListChange {
        val kept = pend(userId, workspaceId) { owed ->
            val ends = owed.ends.mapNotNull { at ->
                if (add == null || at.grant != Grant.of(add)) at else if (at.digest == add.digest) null else at.copy(except = add.digest)
            }
            // One owed for a later list than was looked at stays.
            FamilyOwed(ends + more.ends, owed.looks.filter { at -> than.none { it.name == at.name && (it.from ?: 0) >= (at.from ?: 0) } } + more.looks)
        }.after.ends
        return FamilyListChange(add, more.ends.filter { it !in kept }, more.looks)
    }

    /*
     * A share or link just made (`add`), and the edit that puts it on the folder's list in place of every entry the list held
     * for its pair. What it replaces is owed from here on: what was listed up to `before`, the newest version this phone had
     * seen as it was sent, and a look at the rest, for one listed later may be a newer share.
     */
    internal fun made(userId: String, workspaceId: String, add: FamilyListEntry, before: ULong, than: List<FamilyLook> = emptyList()): FamilyListChange {
        val replaced = if (before > 0uL) listOf(endFor(Grant.of(add), addedAt = before, except = add.digest)) else emptyList()
        return owe(userId, workspaceId, FamilyOwed(replaced, listOf(FamilyLook(Grant.of(add), add.digest))), than, add)
    }

    /*
     * The folder's family ended for this account (`ended`): nothing is owed its list any more, nor to be resumed or told. The
     * mark stays: it refuses an older list should the family come back. Throws while it couldn't be let go of, also where the
     * file can't be read now; one that is damaged owes nothing.
     */
    fun end(userId: String, workspaceId: String) = synchronized(FamilyCopies.LOCK) {
        val kept = whole(userId, workspaceId) ?: run { file(userId, workspaceId)?.readText(); return }
        if (kept != Kept(kept.mark)) write(userId, workspaceId, kept)
    }

    /* An item key change this phone started (kept before it is walked) or walked to its end. */
    fun started(userId: String, workspaceId: String, run: String) = synchronized(FamilyCopies.LOCK) {
        val kept = whole(userId, workspaceId) ?: return
        if (run !in kept.runs) write(userId, workspaceId, kept.copy(runs = kept.runs + run))
    }

    fun walked(userId: String, workspaceId: String, run: String) = synchronized(FamilyCopies.LOCK) {
        val kept = read(userId, workspaceId)
        if (run in kept.runs) write(userId, workspaceId, kept.copy(runs = kept.runs - run))
    }

    /* Shares a repair left off a folder's list, for its manager to be told (FamilySharesEnding). */
    fun tell(userId: String, workspaceId: String, nodeIds: List<String>) = synchronized(FamilyCopies.LOCK) {
        val kept = readWhole(userId, workspaceId)
        write(userId, workspaceId, kept.copy(ending = kept.ending + nodeIds))
    }

    /* Takes what is about to be told off; false when something else took it, or it couldn't be: told once. */
    fun told(userId: String, workspaceId: String, nodeIds: List<String>): Boolean = synchronized(FamilyCopies.LOCK) {
        val kept = read(userId, workspaceId)
        if (!lasts() || nodeIds.isEmpty() || kept.ending.take(nodeIds.size) != nodeIds) return false
        runCatching { write(userId, workspaceId, kept.copy(ending = kept.ending.drop(nodeIds.size))) }.isSuccess
    }

    /* The folders of this account a file is kept for. */
    private fun folders(userId: String): List<String> {
        val prefix = "${userId.lowercase()}_"
        return folder.list().orEmpty().filter { it.startsWith(prefix) && it.endsWith(".shares") }.map { it.removePrefix(prefix).removeSuffix(".shares") }
    }

    /* The folders of this account whose list is owed something; and with shares its manager is still to be told of. */
    fun owing(userId: String): List<String> = folders(userId).filter { !read(userId, it).owed.isEmpty }
    fun ending(userId: String): Map<String, List<String>> = folders(userId).associateWith { read(userId, it).ending }.filterValues { it.isNotEmpty() }

    companion object {
        private const val HELD_NUMBERS = "#numbers"
        fun of(context: android.content.Context, ended: (String) -> Boolean = { false }, open: () -> Boolean = { true }) = at(context.noBackupFilesDir, ended, open)
        /* Beside the family records, so the wipe at every sign-out (AccountStore, FamilyRecords.deleteAll) takes it. */
        fun at(noBackup: File, ended: (String) -> Boolean = { false }, open: () -> Boolean = { true }) =
            FamilySharesStore(File(noBackup, FamilyRecords.FOLDER), ended = ended, open = open)
    }
}

/* How many member list versions a mark keeps, and how many record digests in all (the core's MARK_ENTRIES, MARK_RECORDS). */
private const val MARK_ENTRIES = 64
private const val MARK_RECORDS = 4096

/*
 * `mark` as a read that isn't `seen` may move `held` to (the web's movedMark): a row held at that member list and list
 * version stays as held; any other keeps its version and digest, with the records of the newest row held by then (at a member
 * list version no later than its own) that are on its list still. None held (the folder's first list, made or read here):
 * its own records, so what is listed later for someone who left by then is told from them.
 */
internal fun movedMark(held: FamilySharesMark?, mark: FamilySharesMark): FamilySharesMark {
    val rows = held?.seen.orEmpty()
    return mark.copy(seen = mark.seen.map { row ->
        rows.firstOrNull { it.rosterVersion == row.rosterVersion && it.listVersion == row.listVersion } ?: run {
            val before = rows.filter { it.rosterVersion <= row.rosterVersion && it.records != null }.maxByOrNull { it.rosterVersion }?.records
            val now = row.records?.toSet()
            row.copy(records = if (before == null) row.records else if (now == null) before else before.filter { it in now })
        }
    })
}

/*
 * Two marks as one (the web's mergeMarks): each member list version's row from whichever saw the newer list version there (on
 * a tie `a`'s, with `b`'s records when it is that same list and `b` has them), the newest rows, and, newest first, the record
 * sets that fit in what the core takes.
 */
internal fun mergeMarks(a: FamilySharesMark, b: FamilySharesMark): FamilySharesMark {
    // With them, the higher document number of the two: a row no list could have goes (more than LIST_VERSIONS_AHEAD above its
    // own mark's number, or the merged one for a mark kept without), or it would stay the newest for good.
    val number = maxOf(a.documentVersion ?: 0uL, b.documentVersion ?: 0uL)
    fun known(mark: FamilySharesMark): List<SeenList> {
        val reach = mark.documentVersion ?: number
        if (reach == 0uL || reach > ULong.MAX_VALUE - LIST_VERSIONS_AHEAD) return mark.seen
        return mark.seen.filter { it.listVersion <= reach + LIST_VERSIONS_AHEAD }
    }
    val rows = known(a).associateByTo(java.util.TreeMap()) { it.rosterVersion }
    for (row in known(b)) {
        val held = rows[row.rosterVersion]
        if (held == null || row.listVersion > held.listVersion ||
            (row.listVersion == held.listVersion && row.digest == held.digest && row.records != null)) rows[row.rosterVersion] = row
    }
    var total = 0
    return FamilySharesMark(rows.values.toList().takeLast(MARK_ENTRIES).asReversed().map { row ->
        val records = row.records?.takeIf { total + it.size <= MARK_RECORDS }
        total += records?.size ?: 0
        row.copy(records = records)
    }.asReversed(), if (number > 0uL) number else null)
}

/* How far a list's version may be above its document's number (the core's LIST_VERSIONS_AHEAD). */
internal const val LIST_VERSIONS_AHEAD: ULong = 4294967296uL

/*
 * A mark without the rows no list at the document's `number` could have (the core's rows_in_reach): what a walk's starting
 * mark becomes once the newest mark took a list there, since the repair or read that did let go of them.
 */
internal fun inReach(mark: FamilySharesMark, number: ULong?): FamilySharesMark {
    val limits = listOfNotNull(mark.documentVersion, number).filter { it <= ULong.MAX_VALUE - LIST_VERSIONS_AHEAD }.map { it + LIST_VERSIONS_AHEAD }
    return mark.copy(seen = mark.seen.filter { row -> limits.all { row.listVersion <= it } })
}

/* A share a repair left off the list, still live, by its record's digest (null: none that reads). */
internal data class LeftOff(val nodeId: String, val digest: String?)

/*
 * One folder's list as a writer sees it (the seam the list update runs over): the served document, opening and sealing it
 * under the folder's key, the core's check and signature, and the compare-and-swap PUT, which throws ApiError 409 when
 * another device wrote first.
 */
internal interface FamilySharesDoc {
    fun read(): Pair<String, Int>?
    fun open(version: Int, envelope: String): String
    /* `number`: the document's version it was opened under (its envelope is sealed to it), null with no document. */
    fun check(document: String?, number: ULong?, mark: FamilySharesMark?): FamilySharesChecked
    fun sign(current: String?, number: ULong?, entries: List<FamilyListEntry>, mark: FamilySharesMark?): com.hushos.core.FamilySharesSigned
    /* Sealed under the folder's key at its write version: the envelope (base64url) and the area key version it names. */
    fun seal(version: Int, document: String): Pair<String, Long>
    fun put(base: Int, envelope: String, keyVersion: Long)
    /*
     * A list `check` refused as written out of turn (REPAIRABLE_LISTS), written again by a manager's device over `version`,
     * less what is still owed of `owed` (ListRead.owed; Vault.repairFamilyList). Once that is stored, the shares still live that
     * it left off; none where another device's write came first: read again. Null where this device can't. Keys that moved are thrown.
     */
    fun repair(document: String, version: Int, owed: List<FamilyEnd>): List<LeftOff>? = null
}

/*
 * The core's refusals of a list against this device's mark (family_shares.rs): an older copy (OLDER_LIST), and a list
 * someone with the folder's key wrote out of turn (REPAIRABLE_LISTS: UNLINKED_LIST, GAP_WRITER_LEFT), which a manager's
 * device writes again.
 */
internal const val OLDER_LIST = "The server sent an older list of this folder’s shares than this device has seen."
internal val REPAIRABLE_LISTS = setOf(
    "The server sent a list of this folder’s shares that does not follow the one this device saw.",
    "This folder’s list of shares was last written by someone no longer in the family, after versions this device never saw.",
)
/* Repairs of one list before this device goes on without it (the web's LIST_TRIES). */
internal const val LIST_REPAIRS = 3

internal fun repairable(error: Throwable) = error is CoreException && error.message in REPAIRABLE_LISTS
internal fun olderList(error: Throwable) = error is CoreException && error.message == OLDER_LIST

/*
 * The folder's list as read and checked: the document served (its envelope and version), what it opened to, and the check. `owed`:
 * the ends this phone owed the list as the read began, all that may be judged by it: one owed since may follow a later list.
 */
internal class ListRead(val served: Pair<String, Int>?, val document: String?, val checked: FamilySharesChecked, val owed: List<FamilyEnd>)

/*
 * The folder's list read and checked against the mark this phone keeps (`kept`). One refused as written out of turn is written
 * again where this person manages the family (`FamilySharesDoc.repair`) and read again, at most LIST_REPAIRS times; any other
 * refusal, or one this device can't repair, is thrown. What the repairs left off is added to `leftOff`, for the caller to tell
 * (tellEnding).
 */
internal fun readCheckedList(doc: FamilySharesDoc, leftOff: MutableList<LeftOff>, kept: () -> FamilySharesStore.Kept): ListRead {
    var repairs = 0
    while (true) {
        val owed = kept().owed.ends
        val served = doc.read()
        val document = served?.let { (envelope, version) -> doc.open(version, envelope) }
        try {
            return ListRead(served, document, doc.check(document, served?.second?.toULong(), kept().mark), owed)
        } catch (refused: CoreException) {
            if (!repairable(refused) || repairs >= LIST_REPAIRS || served == null || document == null) throw refused
            leftOff += doc.repair(document, served.second, owed) ?: throw refused
            repairs++
        }
    }
}

/*
 * Whether a family folder's list write failed because the folder's keys moved on since this phone last checked its family
 * (the server's 409 `key-changed`, the core's key change not reached yet or a document not under the current key): a sync
 * of the family can cure it, then one more try, as the tag list does (TagKeysMoved).
 */
internal fun keysMoved(error: Throwable): Boolean = when (error) {
    is ApiError -> error.status == 409 && error.code == "key-changed"
    is CoreException -> error.message in com.hushos.app.data.drive.KEYS_MOVED
    is FamilyFailure -> (error.raw ?: error.message) in com.hushos.app.data.drive.KEYS_MOVED
    else -> false
}

/* What a list entry is for: an item and its recipient (a user id, lowercase, or `link:<linkId>`). */
data class Grant(val nodeId: String, val grantee: String) {
    companion object {
        fun of(nodeId: String, grantee: String) = Grant(nodeId.lowercase(), grantee.lowercase())
        fun of(entry: FamilyListEntry) = of(entry.nodeId, entry.grantee)
    }
}

/*
 * What this device owes a folder's list, an end or what a share made here replaced (the core's FamilyEnd,
 * docs/family-sharing-design.md, "What an end takes off"). Kept as `node|grantee`, as an earlier release kept every one, and
 * `node|grantee|version|digest|except` where it names more.
 */
internal val FamilyEnd.grant: Grant get() = Grant.of(nodeId, grantee)
internal fun endFor(grant: Grant, digest: String? = null, addedAt: ULong? = null, except: String? = null) = FamilyEnd(grant.nodeId, grant.grantee, digest, addedAt, except)
internal val FamilyEnd.kept: String
    get() = if (digest == null && addedAt == null && except == null) "$nodeId|$grantee"
        else "$nodeId|$grantee|${addedAt ?: ""}|${digest.orEmpty()}|${except.orEmpty()}"

/* Null for one that doesn't read: taken for one that names less, it would take more off. */
internal fun keptEnd(kept: String): FamilyEnd? {
    val parts = kept.split('|')
    if ((parts.size != 2 && parts.size != 5) || parts[0].isEmpty() || parts[1].isEmpty()) return null
    val grant = Grant.of(parts[0], parts[1])
    if (parts.size == 2) return endFor(grant)
    val version = if (parts[2].isEmpty()) null else parts[2].toULongOrNull()?.takeIf { it > 0uL } ?: return null
    return endFor(grant, parts[3].ifEmpty { null }, version, parts[4].ifEmpty { null })
}

/*
 * A look owed at what a folder's list holds for a pair, once this device ended or shared it: what the server, asked after the
 * list was read, doesn't serve as live comes off too (FamilyList.compared). It takes nothing off itself. `except`: the record
 * shared here. Each has a `name` of its own, so an earlier edit's answer never settles a later one. `from`: the version of the
 * document a share's list was sent as; only a list read or stored at that version or later pays it. `sent`: when the share or
 * end it is for went out (epoch seconds). It is kept as that goes, so that an app stopped meanwhile still owes it, and let go of
 * only when the server refuses. While the request may be under way it waits: the server's word would be from before it landed.
 */
data class FamilyLook(
    val grant: Grant, val except: String? = null, val name: String = java.util.UUID.randomUUID().toString(), val from: Int? = null, val sent: Long? = null,
) {
    val kept: String get() = "${grant.nodeId}|${grant.grantee}|${except.orEmpty()}|$name" +
        (sent?.let { "|${from ?: ""}|$it" } ?: from?.let { "|$it" }).orEmpty()

    fun going() = copy(sent = System.currentTimeMillis() / 1_000)
    val underWay: Boolean get() = sent != null && kotlin.math.abs(System.currentTimeMillis() / 1_000 - sent) < REQUEST_SECONDS

    companion object {
        /* No client waits this long for an answer. A clock that was set since counts as over. */
        private const val REQUEST_SECONDS = 120L

        fun of(kept: String): FamilyLook? {
            val parts = kept.split('|')
            if (parts.size !in 4..6 || parts[0].isEmpty() || parts[1].isEmpty() || parts[3].isEmpty()) return null
            val sent = parts.getOrNull(5)?.let { it.toLongOrNull() ?: return null }
            val from = parts.getOrNull(4)?.takeIf { sent == null || it.isNotEmpty() }?.let { it.toIntOrNull()?.takeIf { at -> at > 0 } ?: return null }
            return FamilyLook(Grant.of(parts[0], parts[1]), parts[2].ifEmpty { null }, parts[3], from, sent)
        }
    }
}

/* All this device owes a folder's list. */
data class FamilyOwed(val ends: List<FamilyEnd> = emptyList(), val looks: List<FamilyLook> = emptyList()) {
    val isEmpty: Boolean get() = ends.isEmpty() && looks.isEmpty()
    /* Whether trying again soon may settle something. A look that waits, for a later list or its request, is asked again at each family check. */
    val isDue: Boolean get() = ends.isNotEmpty() || looks.any { it.from == null && !it.underWay }
    /* Each once: an end by all it says, a look by its name, as it is owed for the latest list. */
    fun once() = FamilyOwed(ends.distinct(), looks.groupBy { it.name }.values.map { same -> same.maxBy { it.from ?: 0 } })
}

/*
 * One change to a folder's list (the web's ListChange): what goes on, and what comes off beside what is owed: `ends` only where
 * they couldn't be kept (FamilySharesStore.owe), for what is kept has the say. `looks`: those this edit pays. `closed`: what the
 * first list read for it closed each open end at, by which its later tries go too.
 */
internal class FamilyListChange(val add: FamilyListEntry? = null, var ends: List<FamilyEnd> = emptyList(), var looks: List<FamilyLook> = emptyList()) {
    val closed = HashMap<FamilyEnd, FamilyEnd>()
}

/* What a folder's list holds as this phone read or stored it, and the version of its document (0 with none). */
internal class FamilyListNow(val number: Int, val entries: List<FamilyListEntry>)

/* The records of `entries` that `ends` take off, each looked for among the ends of its own pair only. */
internal fun takenOff(ends: List<FamilyEnd>, entries: List<FamilyListEntry>): Set<String> {
    val owed = ends.groupBy { it.grant }
    return entries.filter { at -> owed[Grant.of(at)].orEmpty().any { com.hushos.core.endsFamilyEntry(it, at) } }.map { it.digest }.toSet()
}

/* One edit of a folder's list at a time on this phone: two would only beat each other's writes. */
private object FamilyListTurns {
    private val turns = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.locks.ReentrantLock>()
    fun of(key: String) = turns.getOrPut(key) { java.util.concurrent.locks.ReentrantLock() }
}

/*
 * A folder's list of shares as this phone edits it, with what it owes the list. `served`: the records among some entries, all of
 * one item, that the server serves as live; null for an answer that isn't whole. `writing`: one edit as a family write, tried
 * once more where the folder's keys moved on. `tell`: what repairs on the way left off, and what the list holds then.
 */
internal class FamilyList(
    private val store: FamilySharesStore, private val user: String, private val ws: String,
    private val doc: () -> FamilySharesDoc,
    private val served: (List<FamilyListEntry>) -> Set<String>?,
    private val writing: (() -> FamilyListNow) -> FamilyListNow = { it() },
    private val tell: (List<LeftOff>, Set<String>) -> Unit = { _, _ -> },
) {
    private fun owed() = store.read(user, ws).owed

    private fun owing(more: FamilyOwed, than: List<FamilyLook>) = store.owe(user, ws, more, than)

    /*
     * The folder's list with `change` made to its entries, and its looks paid by the list as this device then read or stored it:
     * what they find comes off in another edit, at most LIST_LOOKS times over. A share is listed once written, whatever is still
     * owed; an end isn't finished while its look found more, or got no whole answer.
     */
    fun update(first: FamilyListChange) {
        var change = first
        val sharing = first.add != null
        for (time in 0..LIST_LOOKS) {
            val listed = try {
                edited(change)
            } catch (error: Exception) {
                if (time > 0 && sharing) return
                throw error
            }
            val paid = change.looks
            val before = owed()
            val (found, unpaid) = compared(paid, listed)
            val again = sharedSince(before)
            val gone = found.filter { it.grant to it.digest !in again }
            change = owing(FamilyOwed(gone, unpaid), paid)
            if (unpaid.isEmpty()) return
            // No answer, or listed again behind every edit: the family's next check goes on from here.
            if (gone.isEmpty() || time == LIST_LOOKS) {
                if (!sharing) throw ApiError(409, "This folder’s list keeps changing.", "stale")
                return
            }
        }
    }

    /* What was shared here again since `before` was owed: what is owed for that share excepts it. One owed longer says nothing of it. */
    private fun sharedSince(before: FamilyOwed): Set<Pair<Grant, String?>> {
        val now = owed()
        val looks = before.looks.map { it.name }.toSet()
        return ((now.ends - before.ends.toSet()).map { it.grant to it.except } + now.looks.filter { it.name !in looks }.map { it.grant to it.except }).toSet()
    }

    /*
     * What `looks` find: of what `listed`, read or stored by this device just now, holds for their pairs, what the server, asked
     * after that, doesn't serve as live. A share is listed after the server made it, and off the list after the server ended it,
     * so the two can cross: whoever comes last finds the entry. It is owed up to the version it is listed at: one listed since
     * stays. With them, the looks that found something, those the server gave no whole answer to, and those owed for a later list
     * than this (`from`). Its word only ever takes more off: what this device ended itself comes off without it.
     */
    private fun compared(looks: List<FamilyLook>, listed: FamilyListNow): Pair<List<FamilyEnd>, List<FamilyLook>> {
        val found = ArrayList<FamilyEnd>()
        val unpaid = ArrayList<FamilyLook>()
        for (owed in looks.groupBy { it.grant.nodeId }.values) {
            val grants = owed.map { it.grant }.toSet()
            val left = listed.entries.filter { Grant.of(it) in grants }
            val live = if (left.isEmpty()) emptySet() else served(left)
            val off = if (live == null) emptyList() else left.filter { it.digest !in live }
            unpaid += owed.filter { live == null || off.isNotEmpty() || (it.from ?: 0) > listed.number }
            found += off.map { endFor(Grant.of(it), it.digest, it.addedAt) }
        }
        return found to unpaid
    }

    /* One edit, and what the list holds then; what repairs on the way left off told once it is through (a share it lists doesn't end). */
    private fun edited(change: FamilyListChange): FamilyListNow {
        val leftOff = ArrayList<LeftOff>()
        var listed = emptySet<String>()
        try {
            return writing { FamilyListTurns.of("$user/$ws").withLock { attempt(change, leftOff) } }.also { listed = it.entries.map { at -> at.digest }.toSet() }
        } finally {
            tell(leftOff, listed)
        }
    }

    /*
     * Over whatever version is current when it is written: read, checked (the mark of the list read kept), changed, signed at the
     * next version, sealed, written; another device's write first (409 `stale`) is read again and the change made again over
     * theirs, three tries. Nothing is written when the change changes nothing. The mark the signature hands back is kept only
     * once the write landed. What is owed is taken before the list is read (after a repair on the way), and of it only what still
     * stands after is applied: what came to be owed meanwhile may follow a later list. Read, each end is closed at that version,
     * kept so before anything is written, and dropped if it takes nothing off. So neither a failed write, nor one whose answer
     * was lost, nor one another device beat, takes off what is listed later. Looks are settled by none of it.
     */
    private fun attempt(change: FamilyListChange, leftOff: MutableList<LeftOff>): FamilyListNow {
        val doc = doc()
        val add = change.add
        var tries = 0
        while (true) {
            val read = readCheckedList(doc, leftOff) { store.read(user, ws) }
            store.keepMark(user, ws, read.checked.mark)
            val base = read.served?.second ?: 0
            val now = read.checked.list?.entries.orEmpty()
            val version = read.checked.list?.listVersion ?: 0uL
            for (open in read.owed + change.ends) if (open.addedAt == null) change.closed.getOrPut(open) { open.copy(addedAt = version) }
            val was = read.owed.toSet()
            val listed = now.groupBy(Grant::of)
            fun closing(end: FamilyEnd): FamilyEnd? = (change.closed[end] ?: end).takeIf { at -> listed[at.grant].orEmpty().any { com.hushos.core.endsFamilyEntry(at, it) } }
            change.ends = change.ends.mapNotNull(::closing)
            val kept = store.pend(user, ws) { held -> held.copy(ends = held.ends.mapNotNull { if (it in was) closing(it) else it }) }
            val standing = kept.before.ends.filter { it in was }
            // Kept open still, one would take off what is listed after this write: nothing is sent, and it stays owed.
            if (!kept.stored && standing.any { it.addedAt == null }) throw java.io.IOException("not kept")
            val ends = (standing.mapNotNull(::closing) + change.ends).distinct()
            // As they are kept now, those this write settles: where nothing could be kept, that is an end as it was.
            val given = kept.after.ends.intersect((standing + ends).toSet())
            val off = takenOff(ends, now)
            var next = now.filter { it.digest != add?.digest && it.digest !in off }
            if (add != null) {
                val same = next.filter { Grant.of(it) == Grant.of(add) }
                if (next.size >= MAX_LISTED && same.isNotEmpty()) {
                    // No room for what it replaces beside it: looked at before, not after.
                    val asked = owed()
                    served(same)?.let { live ->
                        val again = sharedSince(asked)
                        next = next.filter { it !in same || it.digest in live || Grant.of(it) to it.digest in again }
                    }
                }
                // Listed now, at the version written, also where the list holds the very same record.
                next = next + FamilyListEntry(add.digest, add.nodeId, add.grantee)
            } else if (off.isEmpty()) return FamilyListNow(base, next)
            val signed = doc.sign(read.document, read.served?.second?.toULong(), next, read.checked.mark)
            val (envelope, keyVersion) = doc.seal(base + 1, signed.document)
            // From here on a share's look is owed for the list sent now.
            if (add != null) change.looks = change.looks.map { it.copy(from = base + 1) }.also { looks -> store.pend(user, ws) { it.copy(looks = it.looks + looks) } }
            try {
                doc.put(base, envelope, keyVersion)
            } catch (error: ApiError) {
                // Only another device's write first (`stale`) is merged over: keys that moved are the caller's to catch up with.
                if (error.status != 409 || keysMoved(error) || ++tries >= 3) throw error
                continue
            }
            store.keepMark(user, ws, signed.mark)
            store.pend(user, ws) { it.copy(ends = it.ends.filter { end -> end !in given }) }
            val written = signed.mark.seen.lastOrNull()?.listVersion ?: 0uL
            return FamilyListNow(base + 1, next.map { if (it.addedAt > 0uL) it else it.copy(addedAt = written) })
        }
    }

    companion object {
        /* Edits one share or end makes before the rest of its look is left to the family's next check. */
        const val LIST_LOOKS = 3
        /* The most entries a list holds (the core's MAX_FAMILY_SHARES). */
        const val MAX_LISTED = 4096
    }
}

/* The roster statements a folder's list and records name, as served (base64url): the family's whole chain from route 5. */
internal fun FamilySync.servedRosters(groupId: String): List<String> =
    fetchServed(groupId, 0uL).rosters.map { base64urlEncode(it.statement) }

/* A family folder's list as this vault reads and writes it: the folder's own key in the ledger, the family's rosters. */
internal fun Vault.familySharesDoc(workspaceId: String, rosters: () -> List<String>): FamilySharesDoc {
    val ws = workspaceId.lowercase()
    val served by lazy(rosters)
    return object : FamilySharesDoc {
        override fun read() = api.document(ws, FAMILY_SHARES_KIND)
        override fun open(version: Int, envelope: String) = areaLedger.openDocument(ws, FAMILY_SHARES_KIND, version.toULong(), base64urlDecode(envelope))
        override fun check(document: String?, number: ULong?, mark: FamilySharesMark?) = areaLedger.familySharesCheck(ws, document, number, served, mark)
        override fun sign(current: String?, number: ULong?, entries: List<FamilyListEntry>, mark: FamilySharesMark?) =
            areaLedger.familySharesSign(ws, current, number, served, entries, listedKeys(ws), mark)
        override fun seal(version: Int, document: String) =
            areaLedger.sealDocument(ws, FAMILY_SHARES_KIND, version.toULong(), document).let { base64urlEncode(it.envelope) to it.keyVersion.toLong() }
        override fun put(base: Int, envelope: String, keyVersion: Long) = api.putDocument(ws, FAMILY_SHARES_KIND, base, envelope, keyVersion)
        override fun repair(document: String, version: Int, owed: List<FamilyEnd>) = repairFamilyList(ws, document, version, served, owed)
    }
}

/*
 * The next version of a family folder's list someone wrote out of turn, by a manager's device (the web's repairList): the
 * entries on it that this device also saw before and that the managers' list (GET /groups/:id/shares) still serves as live,
 * less what this device ended itself before it was read (`owed`) and still owes the list (the core's familySharesRepair). Sealed at the version after the
 * one it was read at and put over it, a family write; the mark kept once it is stored. Shares still live that it left off are
 * answered: their item's next key change ends them. None where another write came first; null where this device can't:
 * someone who doesn't manage the family (the server refuses them its list), a mark that holds nothing to go by, one that
 * doesn't read, a request that failed. Keys that moved on are thrown, for the family to be checked again.
 */
internal fun Vault.repairFamilyList(workspaceId: String, document: String, version: Int, rosters: List<String>, owed: List<FamilyEnd>): List<LeftOff>? {
    val ws = workspaceId.lowercase()
    val groupId = familyOf(ws) ?: return null
    val user = familyUserIdOrNull() ?: return null
    val store = familyShares
    return try {
        // After the list: a share made since is live and not on it, never the other way round.
        val live = liveSharesOf(families.api.familyShares(groupId), ws)
        // Its mark and what it still owes the list, whole or not at all.
        val here = store.readWhole(user, ws)
        // One owed since the list was read may follow a later one: it is the next edit's.
        val asked = here.owed.ends.filter { it in owed }.toSet()
        val repaired = areaLedger.familySharesRepair(ws, document, version.toULong(), rosters, here.mark, live.mapNotNull { it.second },
            asked.toList(), listedKeys(ws)) ?: return null
        // An open end goes by the records it takes off this list from here on, kept so before the repair is sent: whoever writes
        // the next one, and under whatever version, those come off, and a share made since stays. One that takes none stays open.
        val off = repaired.ended.groupBy(Grant::of)
        fun byRecord(end: FamilyEnd): List<FamilyEnd> {
            if (end.digest != null || end.addedAt != null) return listOf(end)
            return off[end.grant].orEmpty().filter { com.hushos.core.endsFamilyEntry(end, it) }.map { endFor(end.grant, it.digest, except = end.except) }.ifEmpty { listOf(end) }
        }
        val kept = store.pend(user, ws) { now -> now.copy(ends = now.ends.flatMap { if (it in asked) byRecord(it) else listOf(it) }) }
        // Not kept, so none is sent: the next check tries again.
        if (!kept.stored) return null
        val given = kept.after.ends.intersect(asked + asked.flatMap(::byRecord))
        try {
            writing {
                if (!familyTarget(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
                val sealed = areaLedger.sealDocument(ws, FAMILY_SHARES_KIND, version.toULong() + 1uL, repaired.document)
                api.putDocument(ws, FAMILY_SHARES_KIND, version, base64urlEncode(sealed.envelope), sealed.keyVersion.toLong())
            }
        } catch (error: ApiError) {
            // Another device's write first: read again.
            if (error.status == 409 && !keysMoved(error)) return emptyList()
            throw error
        }
        store.keepMark(user, ws, repaired.mark)
        // None of it is on the list any more. What came to be owed or changed meanwhile stays.
        store.pend(user, ws) { now -> now.copy(ends = now.ends.filter { it !in given }) }
        // Nor is anybody told of what this phone ended itself.
        val said = repaired.kept.toSet() + repaired.ended.map { it.digest } +
            takenOff(asked.toList(), live.mapNotNull { (grant, digest) -> digest?.let { FamilyListEntry(it, grant.nodeId, grant.grantee) } })
        live.filter { (_, digest) -> digest == null || digest !in said }.map { (grant, digest) -> LeftOff(grant.nodeId, digest) }
    } catch (error: Exception) {
        if (error is NotAuthenticated || error is SessionEnded || error is kotlinx.coroutines.CancellationException || keysMoved(error)) throw error
        null
    }
}

/*
 * What is live in a folder as a repair goes by it, by item and recipient, with its record's digest (null: none that reads):
 * the managers' list whole or not at all. An answer without one of its lists, or with a row that names no folder, item or
 * record (null where it has none), is no answer and throws: read as less than it said, live shares would leave the folder's
 * list. A share the server names nobody for is still live, for nobody (an empty recipient).
 */
internal fun liveSharesOf(json: JSONObject, workspaceId: String): List<Pair<Grant, String?>> {
    fun rows(list: String, grantee: (JSONObject) -> String): List<Pair<Grant, String?>> = json.getJSONArray(list).let { rows ->
        (0 until rows.length()).map(rows::getJSONObject).mapNotNull { row ->
            fun text(key: String) = row.said(key) ?: throw org.json.JSONException("no $key")
            text("id")
            val nodeId = text("nodeId")
            if (!row.has("record")) throw org.json.JSONException("no record")
            val record = if (row.isNull("record")) null else shareRecordOf(row.getJSONObject("record")) ?: throw org.json.JSONException("no record")
            if (!text("workspaceId").equals(workspaceId, ignoreCase = true)) return@mapNotNull null
            Grant(nodeId.lowercase(), grantee(row).lowercase()) to record?.let { runCatching { com.hushos.core.shareRecordDigest(it) }.getOrNull() }
        }
    }
    return rows("shares") { it.optJSONObject("grantee")?.said("id").orEmpty() } + rows("links") { com.hushos.core.linkGrantee(it.getString("id").lowercase()) }
}

/* What repairs left off kept for the manager to be told, less what `listed` names (an edit put it on after all). */
internal fun Vault.tellEnding(workspaceId: String, leftOff: List<LeftOff>, listed: Set<String> = emptySet()) {
    val ending = leftOff.filter { it.digest !in listed }.map { it.nodeId }
    val user = familyUserIdOrNull() ?: return
    if (ending.isEmpty()) return
    // One that can't be kept (storage full) stops nothing: the list is stored.
    if (runCatching { familyShares.tell(user, workspaceId.lowercase(), ending) }.isSuccess) FamilySharesEnding.tell(user)
}

/* The folder's list read and checked outside an edit (readCheckedList), what its repairs left off told at once. */
internal fun Vault.readToldList(workspaceId: String, doc: FamilySharesDoc, kept: () -> FamilySharesStore.Kept): ListRead {
    val leftOff = ArrayList<LeftOff>()
    try { return readCheckedList(doc, leftOff, kept) } finally { tellEnding(workspaceId, leftOff) }
}

/*
 * The folder's list read, checked and, where this person manages the family, written again, with this device's mark moved
 * to it: before a roster call seals it again with the folder's new key, so the call vouches for the top folder's shares by
 * it. What fails is left to the call, which ends what it can't vouch for, never refused for it.
 */
internal fun Vault.settleFamilyList(workspaceId: String, groupId: String) {
    val ws = workspaceId.lowercase()
    val user = familyUserIdOrNull() ?: return
    try {
        val read = readToldList(ws, familySharesDoc(ws) { families.servedRosters(groupId) }) { familyShares.read(user, ws) }
        familyShares.keepMark(user, ws, read.checked.mark)
    } catch (error: Exception) {
        if (error is NotAuthenticated || error is SessionEnded || error is kotlinx.coroutines.CancellationException) throw error
    }
}

/*
 * Shares a manager's device left off a folder's list as it wrote it again, still live: their item's next key change ends
 * them. Kept on disk (FamilySharesStore.tell) until the family screens say it once, since the app may be closed; this only
 * says to a screen that is there that `userId` has some.
 */
object FamilySharesEnding {
    private val listeners = java.util.concurrent.CopyOnWriteArraySet<(userId: String) -> Unit>()
    internal val listening: Int get() = listeners.size

    fun listen(listener: (userId: String) -> Unit): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    internal fun tell(userId: String) = listeners.forEach { it(userId) }
}

/*
 * What a manager is told of shares their device's repair left off (the web's endingWords): nothing when none were. By item
 * name where the device has every one, up to three; else "Some shares".
 */
fun endingWords(folder: String?, names: List<String?>): String? {
    if (names.isEmpty()) return null
    val place = folder?.let { " in “$it”" } ?: ""
    val again = "If someone loses access, share with them again."
    val known = names.filterNotNull().distinct()
    if (known.isEmpty() || null in names || known.size > 3) return "Some shares$place will end. $again"
    val listed = if (known.size == 1) "“${known[0]}”" else known.dropLast(1).joinToString(", ") { "“$it”" } + " and “${known.last()}”"
    return "Some shares of $listed$place will end. $again"
}

/* A key change whose items with a share or link wait for the folder's list of shares (the web's RotationWaitsError words). */
const val LIST_WAITS = "A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here."
const val LIST_WAITS_HERE = "HushOS tries again by itself."

/* A family folder's list as this account edits it; null where the folder is no open family's. */
private fun Vault.familyList(ws: String): FamilyList? {
    val groupId = familyOf(ws) ?: return null
    val user = familyUserIdOrNull() ?: return null
    fun edit(attempt: () -> FamilyListNow) = writing {
        if (!familyTarget(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        attempt()
    }
    return FamilyList(familyShares, user, ws, doc = { familySharesDoc(ws) { families.servedRosters(groupId) } }, served = { servedAmong(ws, it) },
        writing = { attempt ->
            try {
                edit(attempt)
            } catch (moved: Exception) {
                // The folder's keys moved on: the family checked again (its new key opened), then one more try, never more.
                if (!keysMoved(moved)) throw moved
                catchUpFamily(groupId)
                edit(attempt)
            }
        }, tell = { leftOff, listed -> tellEnding(ws, leftOff, listed) })
}

/*
 * The records among `entries`, all of one item, that the server serves as live. One it serves without its record stands for
 * whatever is listed for its recipient. Null for an answer that isn't whole: none, no rows, a row that names nobody, or a record
 * that doesn't read.
 */
private fun Vault.servedAmong(ws: String, entries: List<FamilyListEntry>): Set<String>? = quietly {
    val records = HashSet<String>()
    val bare = HashSet<String>()
    fun rows(list: String, grantee: (JSONObject) -> String?) {
        val rows = api.grantRows(entries.first().nodeId, ws, list)
        for (row in (0 until rows.length()).map(rows::getJSONObject)) {
            val to = grantee(row) ?: throw org.json.JSONException("no recipient")
            if (row.isNull("record")) bare.add(to.lowercase())
            else records.add(com.hushos.core.shareRecordDigest(shareRecordOf(row.getJSONObject("record")) ?: throw org.json.JSONException("no record")))
        }
    }
    val (links, people) = entries.partition { it.grantee.startsWith("link:") }
    if (links.isNotEmpty()) rows("links") { it.said("id")?.let { id -> com.hushos.core.linkGrantee(id.lowercase()) } }
    if (people.isNotEmpty()) rows("shares") { it.optJSONObject("grantee")?.said("id") }
    entries.filter { it.digest in records || it.grantee.lowercase() in bare }.map { it.digest }.toSet()
}

/* The newest list version this phone has seen, of those a list could have, and the records on it. */
private fun newestSeen(mark: FamilySharesMark?): Pair<ULong, List<String>> {
    val rows = mark?.let { inReach(it, null).seen }.orEmpty()
    val newest = rows.maxOfOrNull { it.listVersion } ?: 0uL
    return newest to rows.filter { it.listVersion == newest }.flatMap { it.records.orEmpty() }
}

/* A share or link the server made, on its way to its folder's list. Only `grantInFamily` makes one: what it takes off is owed by then. */
internal class FamilyToList(val workspaceId: String, val change: FamilyListChange)

/*
 * A share or link (a role change included) with this `record` made by `send`, one request. What its folder's list comes to owe
 * goes by here alone, in one order: the newest list version this phone has seen is taken right before it is
 * sent; a look at its pair is kept as it goes out (`send` calls what it is handed right before), for one that lands may stand in
 * place of one the list holds; what it replaces is kept as soon as it is made, before anything waits for the list, and whether or
 * not the folder is open by then. A refused one owes nothing. A link's id is new: it replaces nothing. Then `listMade`.
 */
internal fun <T> Vault.grantInFamily(workspaceId: String, record: SignedShareRecord, nodeId: String, grantee: String, send: (going: () -> Unit) -> T): Pair<T, FamilyToList> {
    val ws = workspaceId.lowercase()
    val user = api.session.userId
    val grant = Grant.of(nodeId, grantee)
    val add = FamilyListEntry(com.hushos.core.shareRecordDigest(record), grant.nodeId, grant.grantee)
    val isLink = grant.grantee.startsWith("link:")
    val before = if (isLink) 0uL else newestSeen(familyShares.read(user, ws).mark).first
    val out = FamilyOut(familyShares, user, ws, FamilyOwed(looks = if (isLink) emptyList() else listOf(FamilyLook(grant))))
    val made = try {
        send(out::going)
    } catch (error: Exception) {
        out.failed(error, mayHaveLanded = unanswered(error) || com.hushos.app.data.drive.noAnswer(error))
        throw error
    }
    return made to FamilyToList(ws, familyShares.made(user, ws, add, before, out.off.looks))
}

/*
 * A share or an end on its way out, and what it takes off its folder's list (`off`): the look is kept in the very step the
 * request goes. One that can't be kept holds nothing up.
 */
private class FamilyOut(private val store: FamilySharesStore, private val user: String, private val ws: String, val off: FamilyOwed) {
    private var went = false

    fun going() {
        went = true
        store.pend(user, ws) { it.copy(looks = it.looks + off.looks.map(FamilyLook::going)) }
    }

    /*
     * One that may have landed is owed all it would take off, its look waiting from now on. A refusal lets go of the look. A
     * session that ended meanwhile says neither: the look kept as it went stays.
     */
    fun failed(error: Exception, mayHaveLanded: Boolean) {
        if (!went || error is SessionEnded) return
        store.owe(user, ws, if (mayHaveLanded) FamilyOwed(off.ends, off.looks.map(FamilyLook::going)) else FamilyOwed(), off.looks)
    }
}

/*
 * A share or link just made put on its folder's list. False when it didn't get through: it stands, but a key change won't carry it
 * until the list names it.
 */
internal fun Vault.listMade(made: FamilyToList): Boolean =
    runCatching { (familyList(made.workspaceId) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)).update(made.change) }.isSuccess

/* How long the list may take before an end is sent all the same. */
private const val LIST_LOOK_MS = 3_000L

/* What `read` answers within `ms`; null for one that failed or took longer, which then goes on unheard. */
private fun <T : Any> within(ms: Long, read: () -> T): T? {
    val task = java.util.concurrent.FutureTask(read)
    Thread(task, "family-list-look").apply { isDaemon = true }.start()
    return try {
        task.get(ms, java.util.concurrent.TimeUnit.MILLISECONDS)
    } catch (_: java.util.concurrent.TimeoutException) {
        null
    } catch (_: java.util.concurrent.ExecutionException) {
        null
    }
}

/*
 * What ending a share or link takes off its folder's list: what the list holds for its pair now, before the end is sent, the
 * row's own record where the list doesn't show it yet, and a look at the rest (FamilyLook). One listed later is a share made
 * since, and stays. An end is never held up by the list: one that isn't read and checked in time is judged by the newest this
 * phone has seen, and by its pair alone where the row has no record either. Nothing is written here: a list to repair is repaired
 * by the edit, once what the end takes off is owed.
 */
private fun Vault.endsOf(ws: String, grant: Grant, record: SignedShareRecord?): FamilyOwed {
    val user = familyUserIdOrNull() ?: return FamilyOwed()
    val groupId = familyOf(ws) ?: return FamilyOwed(listOf(endFor(grant)), listOf(FamilyLook(grant)))
    val digest = record?.let { runCatching { com.hushos.core.shareRecordDigest(it) }.getOrNull() }
    val looked = within(LIST_LOOK_MS) {
        val doc = familySharesDoc(ws) { families.servedRosters(groupId) }
        val served = doc.read()
        doc.check(served?.let { (envelope, version) -> doc.open(version, envelope) }, served?.second?.toULong(), familyShares.read(user, ws).mark)
    }
    // Seen now: an older list served to the edit is refused, not taken for one without these.
    if (looked != null) runCatching { familyShares.keepMark(user, ws, looked.mark) }
    val (through, held) = if (looked != null) (looked.list?.listVersion ?: 0uL) to looked.list?.entries.orEmpty().map { it.digest } else newestSeen(familyShares.read(user, ws).mark)
    val ends = if (looked == null && digest == null) listOf(endFor(grant)) else listOfNotNull(
        endFor(grant, addedAt = through).takeIf { through > 0uL },
        digest?.takeIf { it !in held }?.let { endFor(grant, digest = it) },
    )
    return FamilyOwed(ends, listOf(FamilyLook(grant)))
}

/*
 * What this account still owes its family folders' lists (each family check: the background pass, a family page's refresh),
 * tried again now with every look, where the folder takes a write: an end or a share pays only its own. False when any is
 * still due (`FamilyOwed.isDue`).
 */
fun Vault.settleOwedRemovals(workspaceIds: Collection<String>? = null): Boolean {
    val user = familyUserIdOrNull() ?: return true
    val store = familyShares
    var settled = true
    for (ws in store.owing(user).filter { ws -> workspaceIds == null || workspaceIds.any { it.equals(ws, ignoreCase = true) } }) {
        if (!isFamilyWorkspace(ws)) { settled = false; continue }
        try {
            val list = familyList(ws) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
            list.update(FamilyListChange(looks = store.read(user, ws).owed.looks.filter { !it.underWay }))
        } catch (error: Exception) {
            if (error is NotAuthenticated) throw error
        }
        if (store.read(user, ws).owed.isDue) settled = false
    }
    return settled
}

/* The family's member list as the sync that last ran through this vault accepted it. */
internal fun Vault.acceptedChainOf(groupId: String): com.hushos.core.AcceptedRosters? =
    (familyJudge ?: families).acceptedChain(groupId.lowercase()) ?: families.acceptedChain(groupId)

/* What a look at the lists came to: whether the family stood still for it, changed under it, or couldn't be asked. */
internal enum class Looked { STOOD, CHANGED, UNKNOWN }

/*
 * Whether the family is, on the server, as `view` has it, with nobody who has left still on it (route 3): at the same member
 * list, nobody in its due work to mark left, and everyone active on that view still served as active. Someone who has left
 * and isn't marked left is told by the last two; one marked left meanwhile, or let in again since, only by the first. What a
 * folder lists for them in between would pass as made while they were in. An answer that names no head is no answer.
 */
private fun FamilySync.standing(groupId: String, view: FamilyView): Looked {
    val served = api.group(groupId)
    val head = served.headVersion ?: return Looked.UNKNOWN
    val active = served.members.filter { it.state == "active" }.map { it.userId.lowercase() }.toSet()
    val stands = head == view.rosterVersion.toLong() && served.due?.markLeft.orEmpty().isEmpty() && view.members.all { it.userId.lowercase() in active }
    return if (stands) Looked.STOOD else Looked.CHANGED
}

/* Each folder's list kept as seen on its own: one that can't be written (a full disk) waits for the next check, and stops nothing. */
internal fun keepLists(lists: Map<String, SeenList>, keep: (workspaceId: String, row: SeenList) -> Unit) {
    for ((ws, row) in lists) quietly { keep(ws, row) }
}

/* `read`, or null when it fails; a session that ended, or a cancel, is thrown on. */
private fun <T> quietly(read: () -> T): T? = try { read() } catch (error: Exception) {
    if (error is NotAuthenticated || error is SessionEnded || error is kotlinx.coroutines.CancellationException) throw error
    null
}

/*
 * Each writable family folder's list of shares read and checked under `view`'s member list, so this phone's mark holds what is
 * on it (the web's seeFamilyShares). Any member's phone may walk the key change after someone is removed or leaves, and it
 * carries what they had shared only when it saw that listed while they were in the family: read in a removal after its hold,
 * and at every family check.
 *
 * The one read that counts a list as seen, whole (keepSeen); every other only moves the mark on (keepMark).
 *
 * Two steps. Every list is read and checked with no mark kept; then the family is asked again, and the marks are kept only
 * when it stood as `view` has it before the read and after it (`standing`), and only those of lists checked at that very
 * member list (another sync may have accepted a newer one meanwhile). Otherwise nothing is kept: the next check sees them. A
 * folder that can't be read now (no answer, a list that doesn't open or follow what was seen, keys that moved) is left to the
 * next check too. It never stops what asked; CHANGED is for a removal, which syncs and looks again. `holds`: whether what keeps
 * the lists still is still in force (a removal's hold); once it isn't, no mark is kept.
 */
internal fun FamilySync.seeFamilyShares(groupId: String, view: FamilyView, holds: () -> Boolean = { true }): Looked {
    val areas = view.areas.filter { it.openable && it.write == AreaWrite.WRITABLE }
    if (areas.isEmpty()) return Looked.STOOD
    fun look() = quietly { standing(groupId, view) } ?: Looked.UNKNOWN
    look().let { if (it != Looked.STOOD) return it }
    val rosters by lazy { servedRosters(groupId) }
    val lists = LinkedHashMap<String, SeenList>()
    val numbers = HashMap<String, ULong?>()
    for (area in areas) quietly {
        val ws = area.workspaceId.lowercase()
        val served = vault.familySharesDoc(ws) { rosters }
        // A folder that never shared has nothing to see, whatever the mark, and asks for no member list over it (iOS's checkedMark).
        val list = object : FamilySharesDoc by served {
            override fun check(document: String?, number: ULong?, mark: FamilySharesMark?) =
                if (document == null) throw NoSuchElementException("no list") else served.check(document, number, mark)
        }
        // Written again first where this person manages the family and it was written out of turn.
        val read = vault.readToldList(ws, list) { vault.familyShares.read(userId, ws) }
        val checked = read.checked
        numbers[ws] = checked.mark.documentVersion
        // The row this list is at, whole: from its entries, since the core leaves a row already at this version as it was.
        val row = checked.mark.seen.lastOrNull()?.takeIf { it.listVersion == checked.list?.listVersion && it.rosterVersion == view.rosterVersion } ?: return@quietly
        lists[ws] = row.copy(records = checked.list!!.entries.map { it.digest }.distinct().sorted())
    }
    if (lists.isEmpty()) return Looked.STOOD
    look().let { if (it != Looked.STOOD) return it }
    if (!holds()) return Looked.UNKNOWN
    keepLists(lists) { ws, row -> vault.familyShares.keepSeen(userId, ws, row, numbers[ws]) }
    return Looked.STOOD
}

/* The family checked again, as a key change's catch-up: listed by route 2 and synced, so the folder's new key is opened. */
internal fun Vault.catchUpFamily(groupId: String) {
    val sync = familyJudge ?: families
    val summary = sync.list().firstOrNull { it.id.equals(groupId, ignoreCase = true) } ?: throw FamilyFailure(FamilyWords.NOT_IN_FAMILY)
    sync.sync(summary)
}

internal fun Vault.familyUserIdOrNull(): String? = runCatching { api.session.userId.lowercase() }.getOrNull()

/*
 * A share or link that ended off its folder's list: `off` is what it takes off (endsOf), owed on this phone before the list is
 * asked, so an app stopped in between still takes it off later. A write that failed leaves it owed, for the next list write or
 * family check, and the end is said as not done yet (false).
 */
internal fun Vault.unlistFamilyShare(workspaceId: String, off: FamilyOwed): Boolean {
    val user = familyUserIdOrNull() ?: return true
    val change = familyShares.owe(user, workspaceId.lowercase(), off, off.looks)
    return try {
        (familyList(workspaceId.lowercase()) ?: return false).update(change)
        true
    } catch (error: Exception) {
        if (error is NotAuthenticated) throw error
        false
    }
}

/* No definite answer to a request that went out: nothing, a server error, or a reply that isn't the server's. It may have landed. */
internal fun unanswered(error: Exception): Boolean =
    error is Unreachable || (error is ApiError && error.status >= 500) || error is org.json.JSONException

/*
 * A family share or link ended (its maker, or a manager: the server judges), from the share sheet or the managers' list: a
 * family write, then what the list held for it off the folder's list (unlistFamilyShare's answer). `grantee` and `record` are the
 * row's that was pressed, never read again: an ended share is no longer served.
 *
 * Ended already (404 `ended`: an earlier end landed and its answer was lost) is done, and goes on the same way. With no
 * definite answer the end may have landed, and its row be gone at the next look with nobody left to press End: its removal
 * from the list is owed before the failure is said, since a server could otherwise present the record again at the next key
 * change. Any other refusal changes nothing and owes nothing, nor does a 429, which comes before anything is ended, nor an end
 * that never went out: `end` calls what it is handed right before its request goes.
 */
internal fun Vault.endGrant(workspaceId: String, nodeId: String, grantee: String?, record: SignedShareRecord?, end: (going: () -> Unit) -> Unit): Boolean {
    val ws = workspaceId.lowercase()
    val off = if (grantee == null) FamilyOwed() else endsOf(ws, Grant.of(nodeId, grantee), record)
    val out = familyUserIdOrNull()?.let { FamilyOut(familyShares, it, ws, off) }
    try {
        writing {
            if (!familyTarget(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
            end { out?.going() }
        }
    } catch (_: com.hushos.app.data.drive.AlreadyEnded) {
    } catch (error: Exception) {
        // One that ran out of time (408), or met a page of something in between, may have ended too.
        val early = error is ApiError && error.status == 429
        out?.failed(error, mayHaveLanded = !early && (unanswered(error) || com.hushos.app.data.drive.noAnswer(error)))
        throw error
    }
    return grantee != null && unlistFamilyShare(ws, off)
}

/* An end whose removal from the family's list is still owed. */
const val END_UNLISTED = "Ended, but your family’s list still shows it. HushOS tries again by itself."

/*
 * A walk's carry of one batch: the folder's list as served when it was built (what a replacement is written over), what it
 * was opened to and the rosters, and the mark of this device once it has read that list (null: the list didn't read).
 */
internal class WalkCarry(val carry: com.hushos.core.FamilyCarry, val served: com.hushos.core.FamilyDocumentServed?,
    val document: String?, val rosters: List<String>, val mark: FamilySharesMark?)

/*
 * What a walk carries a family folder's shares and links by: its list as served now, the rosters, and this device's mark
 * as it was when the walk began (`start`). Judged by a mark that moved with each batch, a list read twice would pass the
 * second time with what the first reading refused of it. A list whose envelope doesn't open is handed on as "" (the core
 * then finds it unreadable: every grant ends, and the walk writes a fresh empty list in its place once the server took a
 * node it judged). With the document's number, which tells a list written later out of turn from an older copy.
 */
internal fun Vault.familyCarryFor(workspaceId: String, groupId: String, start: FamilySharesMark?): WalkCarry {
    val ws = workspaceId.lowercase()
    val served = api.document(ws, FAMILY_SHARES_KIND)?.let { (envelope, version) -> com.hushos.core.FamilyDocumentServed(version.toULong(), base64urlDecode(envelope)) }
    val document = served?.let { runCatching { areaLedger.openDocument(ws, FAMILY_SHARES_KIND, it.version, it.envelope) }.getOrElse { error ->
        if (error is NotAuthenticated || error is SessionEnded || error is Unreachable) throw error
        ""
    } }
    val rosters = families.servedRosters(groupId)
    return WalkCarry(areaLedger.familyCarry(ws, document, served?.version, rosters, start), served, document, rosters, null)
}

/* What a walk's batch goes by: a carry (`unvouched`: one that ends what the list can't vouch for), or items with a share or link that wait. */
internal sealed interface CarryStanding {
    class Carries(val walk: WalkCarry, val unvouched: Boolean = false) : CarryStanding
    /* `here`: this device can write the list again, but someone else's writes kept coming first. */
    class Waits(val here: Boolean) : CarryStanding
}

/*
 * The walk's carry (`familyCarryFor`), its list held to the newest mark this device has seen since the walk began. One written
 * out of turn is written again where this person manages the family (repairFamilyList) and read again, at most LIST_REPAIRS
 * times. Until a list that follows is stored, the items with a share or link wait, since a share sealed again by a list nobody
 * else has could be missing from the next one. One older than the mark is thrown, nothing ended, unless the mark is from
 * before it kept the document's number, and so can't tell an older copy from a list written out of turn: then they wait for a
 * manager's device. `endUnvouched` (a walk a removal has to finish first): neither waits nor stops, and what the list can't
 * vouch for ends, judged as a list that doesn't read, with the list left as it is. A list that doesn't read is the carry's to
 * answer.
 *
 * A list the newest mark takes is judged by the starting one without the rows no list there could have (inReach): a repair
 * let go of them, and they would refuse every list it writes.
 */
internal fun Vault.standingCarry(workspaceId: String, groupId: String, start: FamilySharesMark?, endUnvouched: Boolean = false): CarryStanding {
    val ws = workspaceId.lowercase()
    var here = false
    var repairs = 0
    while (true) {
        val kept = familyShares.read(api.session.userId, ws)
        val newest = kept.mark
        val walk = familyCarryFor(ws, groupId, start)
        if (walk.carry.unreadable()) return CarryStanding.Carries(walk)
        val refused = try {
            val mark = areaLedger.familySharesCheck(ws, walk.document, walk.served?.version, walk.rosters, newest).mark
            val reached = start?.let { inReach(it, walk.served?.version) }
            val carry = if (reached == start) walk.carry else areaLedger.familyCarry(ws, walk.document, walk.served?.version, walk.rosters, reached)
            return CarryStanding.Carries(WalkCarry(carry, walk.served, walk.document, walk.rosters, mark))
        } catch (refused: CoreException) { refused }
        if (endUnvouched && (repairable(refused) || olderList(refused))) {
            val unjudged = areaLedger.familyCarry(ws, "", walk.served?.version, walk.rosters, newest)
            return CarryStanding.Carries(WalkCarry(unjudged, walk.served, "", walk.rosters, null), unvouched = true)
        }
        if (repairable(refused)) {
            val document = walk.document?.takeIf { it.isNotEmpty() }
            val version = walk.served?.version?.toInt()
            if (repairs >= LIST_REPAIRS || document == null || version == null) return CarryStanding.Waits(here)
            val leftOff = try {
                repairFamilyList(ws, document, version, walk.rosters, kept.owed.ends) ?: return CarryStanding.Waits(here)
            } catch (moved: Exception) {
                // Keys that moved on: this device's to finish, once the family is checked again.
                if (!keysMoved(moved)) throw moved
                return CarryStanding.Waits(true)
            }
            tellEnding(ws, leftOff)
            repairs++
            here = true
            continue
        }
        if (olderList(refused) && newest != null && newest.documentVersion == null) return CarryStanding.Waits(false)
        throw refused
    }
}

/*
 * A list the walk's carry found unreadable, replaced by a fresh empty one this account signs (the core's familySharesReplace)
 * over the version served and the newest one this device saw, its key version with the PUT; the mark the replacement hands
 * back kept only once the PUT landed. True when it landed (or the list read, and there was nothing to replace).
 */
internal fun Vault.replaceUnreadableList(workspaceId: String, walk: WalkCarry): Boolean {
    val ws = workspaceId.lowercase()
    // Numbered over the newest list this device saw, not the one it judged the walk by.
    val over = areaLedger.familyCarry(ws, walk.document, walk.served?.version, walk.rosters, familyShares.read(api.session.userId, ws).mark)
    val signed = areaLedger.familySharesReplace(ws, over, walk.served, listedKeys(ws)) ?: return true
    val base = walk.served?.version ?: 0uL
    val sealed = areaLedger.sealDocument(ws, FAMILY_SHARES_KIND, base + 1uL, signed.document)
    api.putDocument(ws, FAMILY_SHARES_KIND, base.toInt(), base64urlEncode(sealed.envelope), sealed.keyVersion.toLong())
    familyShares.keepMark(api.session.userId, ws, signed.mark)
    return true
}

/* A roster call's rotations' marks (StagedCall.carries), held with its kept entry until it lands. */
internal fun FamilySync.holdCarries(outboxId: String, carries: List<com.hushos.core.FamilyCarryReport>) =
    vault.familyShares.hold(userId, outboxId, carries.mapNotNull { report -> report.mark?.let { report.workspaceId.lowercase() to it } }.toMap())

/* A kept roster call's end: landed, its rotations' list marks are this device's now; anything else drops them. */
internal fun FamilySync.carriesEnded(outboxId: String, landed: Boolean) {
    val store = vault.familyShares
    val marks = store.take(userId, outboxId)
    if (landed) for ((ws, mark) in marks) store.keepMark(userId, ws, mark)
}

/* The rosters and mark a roster call's rotation carries a folder root's shares and links by (AreaRotation.familyShares). */
internal fun Vault.familySharesRotation(workspaceId: String, groupId: String): com.hushos.core.FamilySharesRotation =
    com.hushos.core.FamilySharesRotation(families.servedRosters(groupId), familyShares.read(api.session.userId, workspaceId).mark)

/* The share role a record names. */
internal fun shareRole(role: String): com.hushos.core.ShareRole = if (role == "editor") com.hushos.core.ShareRole.EDITOR else com.hushos.core.ShareRole.VIEWER

// The family's setting

/* "Off", "Managers", "Everyone": what family settings show and offer. */
fun SharingPolicy.label(): String = when (this) {
    SharingPolicy.OFF -> "No one"
    SharingPolicy.MANAGERS -> "Managers"
    SharingPolicy.EVERYONE -> "Everyone"
}

/* Whether moving from `from` to `to` lets fewer people share, which ends what the new setting no longer allows: asked first. */
fun narrows(from: SharingPolicy, to: SharingPolicy): Boolean = to.ordinal < from.ordinal

/* What a change of the sharing setting came to. */
sealed interface PolicyEnd {
    data object Landed : PolicyEnd
    data class Pending(val words: String) : PolicyEnd
    data class Refused(val words: String) : PolicyEnd
    data object Wiped : PolicyEnd
}

/* The setting's own refusals, in the person's words (the core's UNKNOWN_POLICY and NOT_MANAGER). */
internal const val UPDATE_TO_CHANGE = "Update HushOS to change these settings."
internal const val MANAGERS_ONLY = "Only someone who manages the family can change this."

/*
 * Sharing for the family (docs/family-sharing-design.md 1): a new member list with the `sharing` policy at `to`, signed by
 * this manager (the core's policies_body) and sent to route 7 through the staging gate and the outbox, as every roster call
 * is. Only a manager: refused here before anything is staged, and by the core too. A list carrying a policy this app
 * doesn't know is never changed here. Another manager's change first (`stale`) is built over, three times at most.
 */
fun FamilySync.setSharing(summary: GroupSummary, to: SharingPolicy): PolicyEnd =
    changePolicies(summary) { if (it.sharing == to) null else mapOf("sharing" to sharingPolicyValue(to)) }

/* Nothing to sign: the list says so already, by another manager or by this change, whose answer was lost. */
private class AlreadySet : Exception()

/*
 * A settings change: `changes` says what, asked of the very list it is signed over, each time it is made; null where that is
 * so already. `StageRefused` refuses it in its words.
 */
internal fun FamilySync.changePolicies(summary: GroupSummary, changes: (FamilyView) -> Map<String, String>?): PolicyEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { PolicyEnd.Wiped }) {
        repeat(3) {
            val staged = try {
                stageCall(summary) { view, revision, _ ->
                    val me = view.members.firstOrNull { it.userId.equals(userId, ignoreCase = true) }
                    if (me == null || "members" !in me.roles) throw StageRefused(MANAGERS_ONLY)
                    if (view.unknownPolicies) throw StageRefused(UPDATE_TO_CHANGE)
                    ledger.policiesBody(vault.ownIdentities(), com.hushos.app.data.account.Auth.identity(vault.context, vault.api.session), summary.id,
                        revision, changes(view) ?: throw AlreadySet())
                }
            } catch (_: AlreadySet) {
                return@notMemberLetsGo PolicyEnd.Landed
            }
            val sent = when (staged) {
                is Staged.Call -> try {
                    sendKept(summary, staged.kept)
                } catch (failed: Exception) {
                    if (failed is NotAuthenticated || failed is kotlinx.coroutines.CancellationException ||
                        (failed is GroupsApiError && failed.isNotMember)) throw failed
                    return@notMemberLetsGo PolicyEnd.Pending(GroupsApiError.NO_ANSWER)
                }
                is Staged.Refused -> return@notMemberLetsGo PolicyEnd.Refused(staged.words)
                Staged.Wiped -> return@notMemberLetsGo PolicyEnd.Wiped
                // Already so: nothing to send.
                Staged.Unchanged -> return@notMemberLetsGo PolicyEnd.Landed
                Staged.Waiting -> return@notMemberLetsGo PolicyEnd.Refused(earlierWaiting(summary.name))
            }
            when (sent) {
                CallEnd.Landed -> return@notMemberLetsGo PolicyEnd.Landed
                CallEnd.Stale -> {}
                is CallEnd.Pending -> return@notMemberLetsGo PolicyEnd.Pending(sent.reason)
                is CallEnd.Refused -> return@notMemberLetsGo PolicyEnd.Refused(sent.words)
                CallEnd.Wiped -> return@notMemberLetsGo PolicyEnd.Wiped
                CallEnd.OtherKeys, CallEnd.Other, CallEnd.Withheld -> return@notMemberLetsGo PolicyEnd.Refused("Nothing was changed.")
            }
        }
        PolicyEnd.Refused("${summary.name} keeps changing. Try again in a moment.")
    }
}

// Shared outside the family: the managers' list

/* One share or link made from the family's folders, as route GET /groups/:id/shares lists it for a manager. */
data class OutsideShare(
    val id: String, val workspaceId: String, val nodeId: String, val createdAt: String,
    val sharedBy: String?,
    /* Null for a link. */
    val grantee: String?,
    val link: Boolean,
    /* A link's only: it asks for a password too. */
    val hasPassword: Boolean = false,
    /* Its maker's record, as served, and whom it is for (a share's grantee id; a link's is `link:<id>`). */
    val record: SignedShareRecord? = null,
    val granteeId: String? = null,
)

internal fun outsideSharesOf(json: JSONObject): List<OutsideShare> {
    // As a sentence says them (the core's shown_name).
    fun name(person: JSONObject?) = person?.let { lineName(it.optString("name"), it.optString("email")) }
    fun JSONArray?.objects() = this?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) } }.orEmpty()
    val shares = json.optJSONArray("shares").objects().map {
        OutsideShare(it.getString("id"), it.getString("workspaceId"), it.getString("nodeId"), it.optString("createdAt"),
            name(it.optJSONObject("sharedBy")), name(it.optJSONObject("grantee")) ?: "someone", link = false, record = shareRecordOf(it.optJSONObject("record")),
            granteeId = it.optJSONObject("grantee")?.optString("id")?.ifEmpty { null })
    }
    val links = json.optJSONArray("links").objects().map {
        OutsideShare(it.getString("id"), it.getString("workspaceId"), it.getString("nodeId"), it.optString("createdAt"),
            name(it.optJSONObject("sharedBy")), null, link = true, hasPassword = it.optBoolean("hasPassword"), record = shareRecordOf(it.optJSONObject("record")))
    }
    return (shares + links).sortedByDescending { it.createdAt }
}

/* The family's shares and links, for a manager; a not-member lets go of the family as every family read does. */
fun FamilySync.outsideShares(groupId: String): List<OutsideShare> = notMemberLetsGo(groupId, { emptyList() }) {
    // Only the family's own folders (route 25 proved them): a row naming any other workspace is the server's word alone.
    outsideSharesOf(api.familyShares(groupId)).filter { vault.familyOf(it.workspaceId)?.equals(groupId, ignoreCase = true) == true }
}

/*
 * End: the share or link deleted (the drive's DELETE /shares/:id or /links/:id, which the server allows its maker or a
 * manager), a family write decided at its entry; then what the list held for it taken off (endsOf).
 */
fun Vault.endOutside(share: OutsideShare): Ended {
    val ws = share.workspaceId.lowercase()
    val grantee = if (share.link) com.hushos.core.linkGrantee(share.id.lowercase()) else share.granteeId
    // A share the server names nobody for can't be taken off the list here: said as not done.
    val listed = endGrant(ws, share.nodeId, grantee, share.record) { if (share.link) api.revokeLink(share.id, ws, it) else api.revokeShare(share.id, ws, it) }
    // New keys for the item, as Stop sharing gives in My files (design 4, as built). Ended already: a re-key that didn't
    // finish is said as that, never as the end failing (the item stays due and a manager's device takes it up).
    return try {
        Ended(rekeyFamilyItem(ws, share.nodeId), listed)
    } catch (error: Exception) {
        if (error is NotAuthenticated) throw error
        throw RekeyUnfinished(error, listed)
    }
}

/* What an end came to: the item's new keys, and whether the family's list no longer names it (else it is owed). */
data class Ended(val rekey: Rekey, val listed: Boolean)

/* A share or link ended whose item's new keys didn't finish: said, and left due. */
class RekeyUnfinished(cause: Throwable, val listed: Boolean = true) : Exception(cause.message, cause)

/*
 * What re-keying a family folder's item came to: new keys walked through it (the other listed shares and links carried),
 * or left due: its folder's top folder, which only the member list re-keys ("Replace keys", a manager's), another key
 * change running in the folder, after which it is taken up, or its shared items waiting for the folder's list (WalkWaits);
 * or set aside, as nothing opens it.
 */
enum class Rekey { REKEYED, TOP, BUSY, WAITS, ASIDE }

/*
 * New keys for a family folder's item whose share or link ended (the web's rekeyItem): a Drive key change started at the
 * item (403 `forbidden`: it is the folder's top; 409, or a run from another node: busy), then walked through the item and
 * everything under it as a family walk is, carrying the folder's other listed shares and links (walkFamilyFolder with
 * the family carry). A family write like any other, one walk of the folder at a time. `thawing`: the item was set aside, and opens
 * after all. `repair`: it puts back what a key change replaced.
 */
fun Vault.rekeyFamilyItem(workspaceId: String, nodeId: String, thawing: Boolean = false, repair: Boolean = false, checkStop: () -> Unit = {}): Rekey {
    val ws = workspaceId.lowercase()
    // This account's present keys, before a change that couldn't be walked without them begins at the server.
    servedIdentityKeys()
    val (runFrom, target) = try {
        writing {
            if (!familyTarget(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
            api.startRotationRun(ws, nodeId, thawing, repair)
        }
    } catch (refused: ApiError) {
        if (refused.status == 403 && refused.code == "forbidden") return Rekey.TOP
        if (refused.status == 409) return Rekey.BUSY
        throw refused
    }
    if (runFrom != null && !runFrom.equals(nodeId, ignoreCase = true)) return Rekey.BUSY
    // Kept before the walk: one cut short (the app stopped, no answer) is resumed by this phone at its next family check.
    val run = "${nodeId.lowercase()}@$target"
    val user = api.session.userId
    val store = familyShares
    store.started(user, ws, run)
    var aside = false
    try {
        FamilyWalkLocks.hold(ws) { walkFamilyFolder(WalkTarget(ws, null, nodeId, target), checkStop = checkStop, setAside = { aside = true }) }
    } catch (_: WalkWaits) {
        // Still running, and taken up again as any key change left part way is (the web's rekeyItem).
        return Rekey.WAITS
    }
    store.walked(user, ws, run)
    return if (aside) Rekey.ASIDE else Rekey.REKEYED
}

/*
 * A manager's device, after a sync: every item of each writable family folder still due for new keys (GET .../rekeys),
 * re-keyed in turn; a top folder by Replace keys (the member list's rotation); a busy folder left for the next pass. Folders
 * with a key change running are left to their walk. The outcomes, by folder and item.
 */
fun FamilySync.rekeyDue(summary: GroupSummary, view: FamilyView, checkStop: () -> Unit = {}): List<Pair<String, Rekey>> {
    val me = view.members.firstOrNull { it.userId.equals(userId, ignoreCase = true) } ?: return emptyList()
    val manages = "members" in me.roles
    val store = vault.familyShares
    val out = ArrayList<Pair<String, Rekey>>()
    var stopped: Exception? = null
    for (area in view.areas.filter { it.openable && it.write == AreaWrite.WRITABLE }) try {
        checkStop()
        // An item's key change that started and was cut short holds the folder: every later one is refused (busy) until
        // it ends. A manager's device walks any such run route 25 names (its node and target are the server's: a key
        // change only ever seals again what the walker can open and judge), and so does the device that started it.
        // The folder's top's own (the member list's) is walkTarget's, not this.
        val run = area.rotation
        if (run != null) {
            if (area.root?.id?.equals(run.nodeId, ignoreCase = true) != false) continue
            val mine = "${run.nodeId.lowercase()}@${run.targetEpoch}" in store.read(userId, area.workspaceId).runs
            if (!manages && !mine) continue
            walk(summary.id, WalkTarget(area.workspaceId, run.id, run.nodeId, run.targetEpoch, area.changeSeq), checkStop = checkStop, byItself = true)
            store.walked(userId, area.workspaceId, "${run.nodeId.lowercase()}@${run.targetEpoch}")
            out.add(run.nodeId to Rekey.REKEYED)
        }
        // Due items are a manager's device's to take up.
        if (!manages) continue
        for (nodeId in vault.api.rekeysDue(area.workspaceId)) {
            checkStop()
            val result = vault.rekeyFamilyItem(area.workspaceId, nodeId, checkStop = checkStop)
            out.add(nodeId to result)
            if (result == Rekey.TOP) replaceKeys(summary, area.workspaceId)
            if (result == Rekey.TOP || result == Rekey.BUSY) break
        }
    } catch (stuck: Exception) {
        // Its shared items wait for the folder's list: nothing failed, what else is due in the folder comes after it, and the other
        // folders' are due all the same.
        if (stuck is WalkWaits) {
            area.rotation?.let { out.add(it.nodeId to Rekey.WAITS) }
            continue
        }
        // Nothing more is to be had of this folder before an update.
        if (stuck is WalkOutdated) continue
        // An item in this folder can't take the new keys, or doesn't open here: the other folders' are due all the same.
        if (stuck !is WalkStopped && stuck !is NewerFormat && stuck !is com.hushos.core.CoreException) throw stuck
        stopped = stopped ?: stuck
    }
    stopped?.let { throw it }
    return out
}

/*
 * A family folder item's name for a list (the managers'): the row this vault holds, else the folder the change feed puts
 * it in listed through the ledger, which opens it. Null when it can't be named.
 */
fun Vault.familyItemNamed(workspaceId: String, nodeId: String): Opened? {
    item(workspaceId, nodeId)?.let { return it }
    try {
        val parent = parents[nodeId] ?: parentInFeed(workspaceId, nodeId) ?: return null
        listChildren(parent, workspaceId)
    } catch (error: Exception) {
        if (error is NotAuthenticated || error is SessionEnded || error is Unreachable) throw error
        return null
    }
    return item(workspaceId, nodeId)
}

/* Where the workspace's change feed puts `nodeId` now (the feed only says where to look). */
private fun Vault.parentInFeed(workspaceId: String, nodeId: String): String? {
    var cursor = 0
    var parent: String? = null
    repeat(64) {
        val feed = api.changes(workspaceId, cursor)
        feed.changes.lastOrNull { it.node?.id.equals(nodeId, ignoreCase = true) }?.node?.let { parent = it.parentId }
        if (!feed.hasMore || feed.nextCursor <= cursor) return parent
        cursor = feed.nextCursor
    }
    return parent
}

/* The core's SHARING_NOT_ALLOWED: the family's setting doesn't let this person share from its folders. */
const val SHARING_OFF = "Your family’s managers haven’t turned on sharing for you."

/*
 * Refused before anything is looked up, minted or sent when the member list this vault's family sync last accepted doesn't
 * let this account share from the folder (the core refuses again when the record is signed, over the committed chain).
 */
internal fun Vault.requireMayShare(workspaceId: String) {
    val groupId = familyOf(workspaceId) ?: return
    val chain = acceptedChainOf(groupId) ?: return
    if (!chain.mayShare(api.session.userId.lowercase())) throw FamilyFailure(SHARING_OFF)
}

/*
 * The same with the family checked afresh: what a photo is cleaned or replaced for, asked before anything is made, so a
 * setting or a role changed since the sheet opened stops it there and not after the original is gone. A check that gets no
 * answer, or a family that doesn't check, stops it too.
 */
fun Vault.requireShareableNow(item: Opened) {
    val ws = item.node.workspaceId
    if (isFamilyWorkspace(ws)) {
        val groupId = familyOf(ws) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        val sync = familyJudge ?: families
        val summary = sync.list().firstOrNull { it.id.equals(groupId, ignoreCase = true) } ?: throw FamilyFailure.notInFamily
        when (val state = sync.sync(summary)) {
            is FamilyState.Accepted -> {}
            FamilyState.Wiped -> throw FamilyFailure.notInFamily
            is FamilyState.Failed -> throw FamilyFailure(state.words)
            else -> throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        }
    }
    shareableAsFamily(item)
}

/*
 * The same, handing back `item` as it is to be shared: the check may bring a key another member gave the folder, under which
 * it opens only from a listing of now. Held to the name and contents that were shown.
 */
fun Vault.openedToShareNow(item: Opened): Opened {
    requireShareableNow(item)
    if (!isFamilyWorkspace(item.node.workspaceId)) return item
    try { writableKey(item) } catch (moved: Exception) {
        return listedNow(item)?.takeIf { it.name == item.name && it.node.currentVersion?.id == item.node.currentVersion?.id }
            // Asked again: a manager may have turned sharing off since the first check, and a key change under way may not have reached it yet.
            ?.also { requireShareableNow(it); writableKey(it) } ?: throw moved
    }
    return item
}

/* A family share or link made whose digest the folder's list of shares didn't take: it stands, but a key change would end it. */
internal const val FAMILY_UNLISTED = "Shared, but it may end by itself later. Share it again to fix that."

/* A core refusal of a family share in the person's words (the core's SHARING_NOT_ALLOWED says itself). */
internal fun familyShareRefused(error: CoreException): Exception = FamilyFailure(FamilyWords.keyChangeWords(error.message.orEmpty()))


// A family's share, as its recipient sees it

/*
 * Whether a share made from a family folder carries a record its maker signed for this item and this account (the web's
 * familyRecordHolds): the maker trusted as a granter is (their pin, or pinned on first sight; the granter's own verdict
 * when they sealed it too), then the core's check against their keys and this account's identities, never the
 * ML-DSA key the record carries.
 */
internal fun Vault.familyRecordHolds(share: ShareView, family: ShareFamily, granter: GranterKey, pass: MountPass?, identities: List<IdentityKeys>): Boolean {
    val record = family.record ?: return false
    val sharerId = family.sharerId ?: return false
    val keys = if (sharerId.equals(share.granterId, ignoreCase = true)) granter.keys else {
        val served = family.sharer ?: return false
        trustGranter(share.copy(granterId = sharerId, granterName = family.sharerName, granterEmail = family.sharerEmail, granter = served),
            explicit = false, pass = pass).keys
    }
    return recordHoldsFor(record, sharerId, keys, share.workspaceId, share.node.id, api.session.userId, identities)
}

/* The core's check of a family share's record as its grantee: this account's identities' X25519 and ML-KEM keys. */
fun recordHoldsFor(record: SignedShareRecord, sharerId: String, sharer: List<com.hushos.core.GranterKeys>, workspaceId: String, nodeId: String,
    me: String, identities: List<IdentityKeys>): Boolean {
    val mine = identities.mapNotNull { keys ->
        val kem = keys.kemPublicKey ?: return@mapNotNull null
        runCatching { com.hushos.core.GranteeKeys(base64urlDecode(keys.encryptionPublicKey), base64urlDecode(kem)) }.getOrNull()
    }
    return sharer.any { com.hushos.core.shareRecordCheckAsGrantee(record, sharerId.lowercase(), it.keys, workspaceId.lowercase(), nodeId.lowercase(), me.lowercase(), mine) }
}

/* Who a received share came from, on its row: "From Maya in Lindqvist family" for a family's, else "From Maya". */
fun receivedFrom(share: ShareView): String {
    val family = share.family
    if (family != null && family.name.isNotEmpty()) {
        val who = com.hushos.app.data.trust.firstNameOf(family.sharerName.ifEmpty { family.sharerEmail }.ifEmpty { share.granterName.ifEmpty { share.granterEmail } })
        return "From $who in ${family.name}"
    }
    return "From " + com.hushos.app.data.trust.firstNameOf(share.granterName.ifEmpty { share.granterEmail })
}

/* A received family share's mark: Unverified only when its record didn't hold; nothing when it did. */
fun familyShareMark(verified: Boolean?): String? = if (verified == false) "Unverified" else null

/* The server's refusals of a family share that are the person's to read (409 `member`, `shared-by-other`). */
const val SHARE_TO_MEMBER = "They’re in your family, so they can already open this."
const val SHARED_BY_OTHER = "Someone in your family already shared this with them. Only they or a family manager can change it."

/* The server's caps: 1,000 active shares on one item (409 `too-many-shares`), and on links, of an item or a whole family (`too-many-links`): it says which. */
const val TOO_MANY_SHARES = "It’s shared with as many people as it can be. Stop sharing with someone first."

fun familyShareRefusal(error: ApiError): Exception? = when {
    error.status != 409 -> null
    error.code == "member" -> com.hushos.app.data.drive.Refused("Nothing was shared", SHARE_TO_MEMBER)
    error.code == "shared-by-other" -> com.hushos.app.data.drive.Refused("Nothing was shared", SHARED_BY_OTHER)
    error.code == "too-many-shares" -> com.hushos.app.data.drive.Refused("Nothing was shared", TOO_MANY_SHARES)
    error.code == "too-many-links" -> com.hushos.app.data.drive.Refused("No link was made", error.message ?: "Turn a link off first.")
    else -> null
}
