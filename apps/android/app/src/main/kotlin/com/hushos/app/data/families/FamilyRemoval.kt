package com.hushos.app.data.families

import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.ADD_LINKS_KIND
import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.trust.AccountChange
import com.hushos.app.data.trust.Added
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.ContactProblem
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.trust.continueWith
import com.hushos.app.data.trust.guardedStandings
import com.hushos.app.data.trust.standingWith
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.accountKeyVersion
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.familyPin
import com.hushos.app.data.vault.familyTarget
import com.hushos.app.data.vault.ownIdentities
import com.hushos.app.data.vault.prepareLedger
import com.hushos.app.data.vault.writing
import com.hushos.core.AlsoOnList
import com.hushos.core.AreaRotation
import com.hushos.core.ChainRoute
import com.hushos.core.CoreException
import com.hushos.core.IdentityEnvelope
import com.hushos.core.MemberKeys
import com.hushos.core.MembersRole
import com.hushos.core.PreviousRoot
import com.hushos.core.PreviousRootRepair
import com.hushos.core.ReplacedDocument
import com.hushos.core.RosterCall
import com.hushos.core.ServedDocument
import com.hushos.core.StagedCall
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import org.json.JSONObject

/*
 * The calls that give family folders new keys, on a manager's phone (docs/groups-mobile-plan.md, Android 5b; the web's
 * lib/groups/removal.ts, rotations.ts, outbox.ts's rebuild and spaces.ts's deleteFamilyFolder): Remove from family, marking
 * the departed left (route 3's `due.markLeft`, a 409 `left-due`), a folder's key replacement (route 3's `due.rotations`),
 * Delete family folder, and the previous top-folder key a walk needs repaired. Every one is the core's (Core 5b), staged
 * over the committed chain and sent through the outbox with #265's rules; a call the server answers `rotating`,
 * `epoch-stale`, `root-moved` or `document-stale` has its folders gathered again and its rotations made again under the same
 * keys and roster (`outbox_rebuild`), never signed again.
 */

/* The workspace documents this client knows (the web's DOCUMENT_KINDS): read for every rotation, with any a 409 names. */
private val DOCUMENT_KINDS = listOf("tags", FAMILY_SHARES_KIND, ADD_LINKS_KIND)
private val KIND = Regex("^[a-z][a-z0-9-]{0,31}$")

/* A key epoch drawn for a family folder's roster rotation: a write into the folder, decided at its entry as every family write is. */
internal fun Vault.drawFamilyEpoch(workspaceId: String): ULong = writing {
    if (!familyTarget(workspaceId)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
    api.allocateEpoch(workspaceId)
}

/*
 * One family folder gathered for a rotation (the web's createRotationSource): its top folder as route 29 serves it, a target
 * epoch drawn after it was read (above every epoch the folder carries), and every workspace document of `kinds` (always
 * `folderKinds`: staging, every rebuild and every recheck ask the same function). Read again for every rebuild, never kept.
 * The top folder's shares and links go whole, with their records, and are carried as a walk carries them: only those whose
 * record verifies and whose digest is on the folder's `family-shares` list (docs/family-sharing-design.md 3).
 */
internal fun FamilySync.gather(groupId: String, workspaceId: String, kinds: FolderKinds): AreaRotation {
    val ws = workspaceId.lowercase()
    // Before anything is asked of the server: a list of links read here meanwhile is newer than the one this call gets, and no reason to drop that.
    val linksSeen = vault.linksSeen.read(userId, ws)
    // The list first: one written out of turn is written again now, so the call vouches for the top folder's shares by it,
    // and its mark is read after. The core never refuses the call over the list: what it can't vouch for ends.
    vault.settleFamilyList(ws, groupId)
    val served = api.areaRoot(groupId, ws)
    val target = vault.drawFamilyEpoch(ws)
    val documents = kinds.kinds.mapNotNull { kind ->
        vault.api.document(ws, kind)?.let { (envelope, version) -> ServedDocument(kind, version.toULong(), base64urlDecode(envelope)) }
    }
    val node = served.node
    // As a walk takes the top folder, then put under the folder's next key version (the worker checks it against the roster).
    val root = rotating(served, node.parentKeyEpoch, ws, whole = true).copy(parentKeyEpoch = node.parentKeyEpoch + 1uL)
    val carries = if (root.shareIds.isEmpty() && root.linkIds.isEmpty()) null else vault.familySharesRotation(ws, groupId)
    return AreaRotation(ws, target, root, (node.changeSeq ?: 0).toULong(), documents, carries, linksSeen)
}

/*
 * The document kinds a folder's rotation carries, the one answer for staging, rebuilds and rechecks: the kinds this client
 * knows, every kind the call's rotation of that folder already carries (`body`: a kind a 409 once named stays named, so a
 * later rebuild or recheck never drops it and meets `document-stale` for it again), and any the server names now.
 */
@JvmInline internal value class FolderKinds(val kinds: List<String>)

internal fun folderKinds(body: String?, workspaceId: String, named: Collection<String> = emptyList()): FolderKinds =
    FolderKinds((DOCUMENT_KINDS + kindsIn(body, workspaceId) + named).filter(KIND::matches).toSortedSet().toList())

/* The kinds `body`'s rotation of the folder carries. */
private fun kindsIn(body: String?, workspaceId: String): List<String> {
    val json = body?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return emptyList()
    val wires = json.optJSONArray("rotations")?.let { list -> (0 until list.length()).mapNotNull(list::optJSONObject) }.orEmpty() +
        listOfNotNull(json.optJSONObject("rotation"))
    val wire = wires.firstOrNull { it.optString("workspaceId").equals(workspaceId, ignoreCase = true) } ?: return emptyList()
    val documents = wire.optJSONArray("documents") ?: return emptyList()
    return (0 until documents.length()).mapNotNull { documents.optJSONObject(it)?.optString("kind")?.takeIf(String::isNotEmpty) }
}

/* Every live family folder gathered: what a removal or marking someone left rotates. */
private fun FamilySync.gatherLive(groupId: String): List<AreaRotation> =
    (liveAreas(groupId) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)).map { gather(groupId, it, folderKinds(null, it)) }

/* What a rotating call's rebuild came to. */
internal sealed interface Rebuilt {
    class Kept(val kept: FamilyOutbox.Kept) : Rebuilt
    /* Not rebuilt now: kept as it was, with why. */
    class Unsent(val words: String) : Rebuilt
    data object Wiped : Rebuilt
}

/* The web's words for a 409 naming a folder the kept call doesn't rotate: walked or rebuilt by nobody here. */
private const val NOT_THIS_CALLS = "The server named a folder this change does not rotate."

/*
 * A kept rotating call rebuilt after the server's answer (the web's sendLocked rebuild cases): `rotating` walks the run the
 * server names to its end first (only in a folder the call rotates: a walk re-keys records as the walker); `epoch-stale` and
 * `root-moved` gather every folder the call rotates again; `document-stale` the folders and kinds it names. A removal's hold is
 * placed again first, so the person can't draw an epoch above the new target meanwhile. The new entry is kept (same outbox
 * id) before it is sent.
 */
internal fun FamilySync.rebuildKept(summary: GroupSummary, kept: FamilyOutbox.Kept, route: ChainRoute, body: String, answer: CallAnswer): Rebuilt {
    val groupId = summary.id
    val pending = callWords(answer, null, summary.name)
    val rotated = rotatedAreas(body)
    val areas: Map<String, List<String>> = when (answer.code) {
        "rotating" -> {
            val data = answer.data ?: return Rebuilt.Unsent(pending)
            val ws = data.optString("workspaceId").lowercase()
            if (ws !in rotated) return Rebuilt.Unsent(NOT_THIS_CALLS)
            val nodeId = data.optString("nodeId").takeIf(FamilyRecords::valid) ?: return Rebuilt.Unsent(pending)
            val target = data.optLong("targetEpoch", -1L).takeIf { it > 0 } ?: return Rebuilt.Unsent(pending)
            holdAgain(summary, route)?.let { return it }
            walkToFinish(groupId, WalkTarget(ws, data.optString("rotationId").ifEmpty { null }, nodeId, target.toULong()))
            mapOf(ws to emptyList())
        }
        "epoch-stale", "root-moved" -> rotated.associateWith { emptyList() }
        "document-stale" -> {
            val named = staleDocuments(answer.data)
            if (named.isEmpty()) return Rebuilt.Unsent(pending)
            if (named.keys.any { it !in rotated }) return Rebuilt.Unsent(NOT_THIS_CALLS)
            named
        }
        else -> return Rebuilt.Unsent(pending)
    }
    holdAgain(summary, route)?.let { return it }
    return Rebuilt.Kept(rebuildWith(summary.id, kept, areas.mapValues { (ws, named) -> folderKinds(body, ws, named) }))
}

/* The kept call made again by the core with these rotations; what it read of the folders' links is kept, also where it fails. */
private fun FamilySync.built(groupId: String, kept: FamilyOutbox.Kept, rotations: List<AreaRotation>): StagedCall = try {
    ledger.outboxRebuild(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), groupId, kept.outboxId, kept.entry, rotations)
} finally {
    vault.linksSeen.raise(userId, ledger.linksReadHere())
}

/*
 * The kept call's rotations of `areas`' folders (with the kinds named, or all) made again by the core, kept over the old
 * entry under the same id. Documents that didn't open are read again once and the rotations of their folders made again
 * (the server may have served junk to this device alone; the web's refetchReplaced). Every rebuild is marked first, with the
 * folders it rebuilt, even when nothing was carried on empty: finishing it rewrites those folders' notes to what the call
 * now carries on empty, so a note from an earlier rebuild never outlives a rebuild that read the document fine.
 */
private fun FamilySync.rebuildWith(groupId: String, kept: FamilyOutbox.Kept, areas: Map<String, FolderKinds>): FamilyOutbox.Kept {
    val rotations = areas.map { (ws, kinds) -> gather(groupId, ws, kinds) }
    val first = built(groupId, kept, rotations)
    val recheck = FamilyOutbox.Recheck(areas.keys.map { it.lowercase() }.toSet(), first.replaced)
    // The rebuilt entry and its marker, in one write: no crash leaves the marker describing the call it replaced.
    outbox.put(userId, groupId, first.outboxId, first.entry, recheck)
    holdCarries(first.outboxId, first.carries)
    return finishRecheck(groupId, FamilyOutbox.Kept(first.outboxId, first.entry), first.body, recheck)
}

/*
 * An entry's recheck settled: documents carried on empty read again once (their folders gathered with those kinds) and the
 * call rebuilt; then, in one write of the entry's file, the call as rebuilt, the notes of every folder the rebuild touched
 * rewritten to what the call now carries on empty (only that: one read fine now loses its note), and the marker gone. A
 * failure or a killed process before that write leaves the entry as it was, marked, and the next send settles it first.
 */
internal fun FamilySync.finishRecheck(groupId: String, kept: FamilyOutbox.Kept, body: String, recheck: FamilyOutbox.Recheck): FamilyOutbox.Kept {
    var current = kept
    var still = recheck.replaced
    if (still.isNotEmpty()) {
        // Each folder gathered with every kind its rotation carries (folderKinds), not only the ones read again: a kind
        // dropped here would be refused `document-stale` at every send.
        val again = still.groupBy({ it.workspaceId.lowercase() }, { it.kind }).map { (ws, kinds) -> gather(groupId, ws, folderKinds(body, ws, kinds)) }
        val call = built(groupId, kept, again)
        still = call.replaced
        current = FamilyOutbox.Kept(call.outboxId, call.entry)
        holdCarries(call.outboxId, call.carries)
    }
    // The entry read again, its folders' notes and the marker gone, in one write.
    outbox.settle(userId, groupId, current.outboxId, current.entry, recheck.areas + recheck.replaced.map { it.workspaceId.lowercase() }, still)
    return current
}

/* A removal's hold placed again before its folders are read (route 27 extends a live one); a refusal keeps the call as it is. */
private fun FamilySync.holdAgain(summary: GroupSummary, route: ChainRoute): Rebuilt? {
    if (route !is ChainRoute.Remove) return null
    return try {
        api.hold(summary.id, route.userId)
        null
    } catch (error: GroupsApiError) {
        if (error.isNotMember) throw error
        Rebuilt.Unsent(callWords(CallAnswer(error.status, error.code, null, error.message), null, summary.name))
    }
}

/* The folders a kept call's body rotates, lowercase. */
private fun rotatedAreas(body: String): Set<String> {
    val json = runCatching { JSONObject(body) }.getOrNull() ?: return emptySet()
    val wires = json.optJSONArray("rotations")?.let { list -> (0 until list.length()).mapNotNull(list::optJSONObject) }.orEmpty() +
        listOfNotNull(json.optJSONObject("rotation"))
    return wires.mapNotNull { it.optString("workspaceId").lowercase().takeIf(FamilyRecords::valid) }.toSet()
}

/* 409 document-stale's folders and kinds: every one its `stale` list names, or the one it names on its own. */
private fun staleDocuments(data: JSONObject?): Map<String, List<String>> {
    val listed = data?.optJSONArray("stale")?.let { list -> (0 until list.length()).mapNotNull(list::optJSONObject) }.orEmpty()
    val rows = listed.ifEmpty { listOfNotNull(data?.takeIf { it.has("workspaceId") && it.has("kind") }) }
    return rows.mapNotNull { row ->
        val ws = row.optString("workspaceId").lowercase().takeIf(FamilyRecords::valid) ?: return@mapNotNull null
        val kind = row.optString("kind").takeIf(KIND::matches) ?: return@mapNotNull null
        ws to kind
    }.groupBy({ it.first }, { it.second }).mapValues { (_, kinds) -> kinds.distinct().sorted() }
}

/* What one rotating call came to: sent, refused before anything was signed, or a removal. Documents carried on empty are said on landing (takeCleared). */
sealed interface Rotated {
    data class Sent(val end: CallEnd) : Rotated
    /* `retry`: nothing definite was said (Staged.Refused's). */
    /* An earlier change kept here is unresolved: nothing was staged (the outbox's gate). */
    data object Waiting : Rotated
    data class Refused(val words: String, val retry: Boolean = false, val continueFirst: Boolean = false) : Rotated
    data object Wiped : Rotated
}

/*
 * A rotating call staged, then sent: documents the core couldn't open (and carried on empty) read again once and the call's
 * rotations of their folders made again (the server may have served junk to this device alone; the web's refetchReplaced),
 * and whatever still doesn't open is said once the call lands.
 */
private fun FamilySync.rotatingCall(summary: GroupSummary, names: (String) -> String?, beforeKept: (String) -> Unit = {},
    goesOn: Boolean = false, listsKeys: Boolean = false, build: (FamilyView, ULong, Map<String, MemberIdentity>) -> RosterCall): Rotated =
    when (val staged = stageOver(summary, beforeKept, listsKeys = listsKeys, build = build)) {
        // sendKept settles the entry's recheck (its documents read again) before it is first sent.
        is Staged.Call -> Rotated.Sent(sendKept(summary, staged.kept, names = names, goesOn = goesOn))
        is Staged.Refused -> Rotated.Refused(staged.words, staged.retry, staged.continueFirst)
        Staged.Wiped -> Rotated.Wiped
        Staged.Unchanged -> Rotated.Refused(UNCHANGED)
        Staged.Waiting -> Rotated.Waiting
    }

/*
 * The web's documents-cleared words: a folder's document that didn't open during a key change is empty now. Never said of
 * the folder's links, which their makers' devices put back.
 */
fun clearedWords(kind: String): String =
    "A family folder’s ${if (kind == "tags") "tags" else "settings"} couldn’t be opened during a key change, and are now empty."

/* The steps a removal shows as it goes (the web's RemovalStep). */
enum class RemovalStep { DEMOTE, HOLD, FINISH, REMOVE }

/* What Remove from family came to (the web's RemovalOutcome). */
sealed interface RemovalEnd {
    /* They're out. */
    data object Removed : RemovalEnd
    /* Someone paused this manager's changes (route 27 answered `held`): who, when route 3 says, and whether the person removed manages the family. */
    data class Held(val heldBy: String?, val targetManages: Boolean) : RemovalEnd
    /* They're not an active member any more: nothing to remove. */
    data object Changed : RemovalEnd
    /*
     * They're still in the family, but not as confirmed: their entry changed (a role, their keys, let in again) or the server
     * said the member list moved. Nothing was changed; the person looks again and confirms (the web's members-changed words).
     */
    data object Moved : RemovalEnd
    /* Kept on this phone and sent again at the next open. */
    data class Pending(val words: String) : RemovalEnd
    data class Failed(val words: String) : RemovalEnd
    data object Wiped : RemovalEnd
    /* Plans they pay for that give nothing end with the removal: asked first, nothing changed. */
    /*
     * `carried`: the removal as it stood (its bindings: the membership confirmed and the one its own demotion left), handed
     * back with the plans' confirmation (removeMember's `carried`), so a demotion already made is still this removal's.
     */
    data class EndsLapsed(val plans: List<FamilyLapsedPlan>, val carried: FamilyOutbox.Removal? = null) : RemovalEnd
}

private const val MAX_REBUILDS = 3

/*
 * Remove from family (the web's removeMember): the plans they pay for that end with them asked first (`endsLapsed` names
 * those the remover confirmed, by id); with `demoteFirst`, `members` taken from them (the way out when they hold this
 * manager); then the hold (route 27) stops their writes and walks in the family's folders, any walk already running in a
 * folder is finished, the folders' lists of shares are read (what they shared outlives them), and only then is the roster marking them left staged, every live folder rotated, with the succession
 * when they managed the family and the new keys' grants, in one call (route 19). A 409 `left-due` marks the departed left
 * first (route 7) and removes again; another manager's change (`stale`) is built over. A removal kept unanswered goes first:
 * a second press signs nothing new while it waits.
 */
fun FamilySync.removeMember(summary: GroupSummary, userId: String, first: String, confirmed: FamilyMember, demoteFirst: Boolean = false, endsLapsed: List<String> = emptyList(),
    names: (String) -> String? = { null }, carried: FamilyOutbox.Removal? = null, onStep: (RemovalStep) -> Unit = {}): RemovalEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { RemovalEnd.Wiped }) {
        // Plans confirmed after `ends-lapsed`: the same removal goes on with its bindings, only the confirmed plans new.
        val removal = carried?.takeIf { it.userId.equals(userId, ignoreCase = true) }?.copy(endsLapsed = endsLapsed, outboxId = null)
            ?: FamilyOutbox.Removal(userId.lowercase(), first, endsLapsed, demoteFirst, FamilyOutbox.Membership.of(confirmed))
        try {
            removeKept(summary, removal, names, pressed = true, onStep)
        } catch (error: Exception) {
            // Said as failed only where nothing of it is kept, or it would be made at a later open behind a "Try again".
            if (error is kotlinx.coroutines.CancellationException || error is NotAuthenticated || (error is GroupsApiError && error.isNotMember) || !stillKept(summary.id, userId)) throw error
            RemovalEnd.Pending(keptForLater(summary.name))
        }
    }
}

/* A removal's member list moved to a state nobody confirmed (FamilyOutbox.Removal.bound): thrown from a build, nothing staged. */
private class NotConfirmed(val present: Boolean) : Exception("not the membership confirmed")

/*
 * One removal's turn. Its intent is kept on this device first, before any read or call (a write that may not be on disk
 * throws, and nothing is asked of the server), so every pending end is a promise the next open keeps (continueRemovals).
 * A pending end keeps it, and the sheet says so: a departure still to mark left, a demotion or the removal unanswered or
 * retryable, a change kept before it, a sync that got no answer, a failure of the network's or the server's for now, a wait
 * for an update of HushOS, or any failure while a call of it is still in the outbox (it may have landed). Every other end
 * drops it: removed, changed, refused, plans to confirm, wiped, and a failure said as it is, after which only a new press
 * removes anyone (`pressed`). One that went on by itself was said to be kept, so only the server's no (`saidNo`), or another
 * membership than the one confirmed, ends it; whatever else stops it, or a lost session, leaves it, but never for ever
 * (`lapsedFor`). It is then said that they weren't removed.
 */
private fun FamilySync.removeKept(summary: GroupSummary, removal: FamilyOutbox.Removal, names: (String) -> String?, pressed: Boolean, onStep: (RemovalStep) -> Unit): RemovalEnd {
    // Counted from the press; one kept without a time from now, as one a clock set back since put ahead.
    val now = System.currentTimeMillis()
    // Pressed again: the call kept for the earlier press is still this removal's, and so is what its first step was to leave.
    val before = if (removal.outboxId != null) null else outbox.removals(userId, summary.id).firstOrNull { it.userId.equals(removal.userId, ignoreCase = true) }
    val asked = removal.copy(at = if (pressed) now else minOf(removal.at ?: now, now), outboxId = removal.outboxId ?: before?.outboxId,
        demoted = if (before != null && before.confirmed == removal.confirmed) before.demoted else removal.demoted)
    outbox.keepRemoval(userId, summary.id, asked)
    // The intent as the turn last wrote it (its demotion's version, its last entry): what a pending end keeps.
    val turn = RemovalTurn(asked, pressed)
    var end = try {
        removeInTurn(summary, turn, names, onStep)
    } catch (moved: NotConfirmed) {
        if (moved.present) RemovalEnd.Moved else RemovalEnd.Changed
    } catch (error: Exception) {
        if (error is kotlinx.coroutines.CancellationException) throw error
        if (error is GroupsApiError && error.isNotMember) throw error
        val unresolved = unresolved(summary.id, turn.removal)
        if (error is NotAuthenticated) {
            if (pressed && !unresolved) outbox.dropRemoval(userId, summary.id, removal.userId)
            throw error
        }
        val waits = unresolved || FamilySync.mayPass(error) || waitsForUpdate(error) || !pressed && !saidNo(error)
        if (waits) RemovalEnd.Pending(keptForLater(summary.name)) else turn.no((error as? GroupsApiError)?.code, FamilyWords.error(error))
    }
    if (turn.undecided && !pressed) end = RemovalEnd.Pending(keptForLater(summary.name))
    // A call of it landed before the family could be read: they're out, which is said now, or were let in again since.
    if (!pressed && removal.landed != null && end == RemovalEnd.Changed) end = RemovalEnd.Removed
    else if (removal.landed == true && (end == RemovalEnd.Moved || end is RemovalEnd.Failed)) end = RemovalEnd.Changed
    // No sheet is open that says whom it was about, so the words do.
    val failed = (end as? RemovalEnd.Failed)?.words
    if (!pressed && (end == RemovalEnd.Moved || failed != null)) end = RemovalEnd.Failed(stoppedWords(removal.first, summary.name, turn.code, failed))
    // A pending end keeps the turn's intent (written again: an entry this turn went on from may have retired it).
    if (end is RemovalEnd.Pending) outbox.keepRemoval(userId, summary.id, turn.removal)
    else outbox.dropRemoval(userId, summary.id, removal.userId)
    // Plans to confirm: handed back with the removal's bindings, for the confirmation to go on with.
    if (end is RemovalEnd.EndsLapsed) return end.copy(carried = turn.removal)
    return end
}

/* Whether their removal is kept for the next open. A record that can't be read now is not none: the next open may read it. */
private fun FamilySync.stillKept(groupId: String, person: String): Boolean = try {
    outbox.removals(userId, groupId).any { it.userId.equals(person, ignoreCase = true) }
} catch (_: OutboxUnreadable) {
    true
}

/* Whether a call of this removal is still kept on this phone: it may have landed, and is sent again. */
private fun FamilySync.unresolved(groupId: String, removal: FamilyOutbox.Removal): Boolean = outbox.list(userId, groupId).any { kept ->
    if (kept.outboxId.equals(removal.outboxId, ignoreCase = true)) return@any true
    val read = try { ledger.outboxOpen(groupId, kept.outboxId, userId, kept.entry) } catch (_: CoreException) { return@any false }
    (read.route() as? ChainRoute.Remove)?.userId.equals(removal.userId, ignoreCase = true)
}

/*
 * Removals a person confirmed that stopped part way, continued at an open once nothing is kept unresolved (resumeOutbox):
 * each as it was asked for (the plans confirmed then, a demotion first). `continued` hears each end; one still pending stays.
 * Whoever has other keys than the list names goes first: removing anyone else would take those keys in (RemovalFirst).
 * Before all go those only to be let go of: kept too long, or of a membership that is another one now. Where this account
 * manages the family no more, all are, in any order: only a manager is told whose keys are other ones. Without an answer to
 * that, all wait for the next open.
 */
internal fun FamilySync.continueRemovals(summary: GroupSummary, names: (String) -> String?, continued: (FamilyOutbox.Removal, RemovalEnd) -> Unit) {
    val kept = outbox.removals(userId, summary.id)
    val view = if (kept.size < 2) null else (syncRevised(summary).state as? FamilyState.Accepted)?.view
    val changed = if (kept.size < 2 || view != null && !manages(view, userId)) emptyList() else try {
        api.managersDue(summary.id).foldIn
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (!FamilySync.mayPass(error)) throw error
        return
    }
    fun over(removal: FamilyOutbox.Removal) = tooLongAgo(removal) ||
        view != null && view.members.none { it.userId.equals(removal.userId, ignoreCase = true) && removal.bound(it) }
    for (removal in kept.sortedBy { if (over(it)) 0 else if (it.userId.lowercase() in changed) 1 else 2 }) {
        val end = removeKept(summary, removal, names, pressed = false) {}
        continued(removal, end)
        if (end == RemovalEnd.Wiped || end is RemovalEnd.Pending) return
    }
}

/*
 * The family synced, as a removal reads it: the view, or what to say instead. A sync that got no answer keeps the removal's
 * intent (Pending); a family that couldn't be checked or looks different here fails, nothing decided (`undecided`).
 */
private fun FamilySync.syncedView(summary: GroupSummary, turn: RemovalTurn): Pair<FamilyView?, RemovalEnd?> = when (val state = syncRevised(summary).state) {
    is FamilyState.Accepted -> state.view to null
    FamilyState.Wiped -> null to RemovalEnd.Wiped
    is FamilyState.Fork -> null to turn.unsure("${summary.name} looks different on this device.")
    is FamilyState.Failed -> null to (if (state.again) RemovalEnd.Pending(keptForLater(summary.name)) else turn.unsure("Couldn’t check ${summary.name}. Try again."))
    else -> null to turn.unsure("Couldn’t check ${summary.name}. Try again.")
}

/* Whom Continue is for, looked for before a removal says that it waits for it, which ends it: read now, or what stops the removal. */
private fun FamilySync.lookAgain(summary: GroupSummary, turn: RemovalTurn): RemovalEnd? {
    val (view, stopped) = syncedView(summary, turn)
    lookForUnlinked(summary.id, view ?: return stopped, fetchIdentities(summary.id))
    return null
}

internal fun manages(view: FamilyView, userId: String) = view.members.any { it.userId.equals(userId, ignoreCase = true) && "members" in it.roles }
internal fun inFamily(view: FamilyView, userId: String) = view.members.any { it.userId.equals(userId, ignoreCase = true) }

/* What a removal says once they're out, wherever it ended. */
fun removedWords(first: String, family: String) = "$first is no longer in $family."

/* How long a removal may go on by itself: past this, only the manager asking again removes anyone. */
internal const val GOES_ON_MS = 3 * 24 * 60 * 60_000L

private fun tooLongAgo(removal: FamilyOutbox.Removal): Boolean = System.currentTimeMillis().let { now -> now - (removal.at ?: now) > GOES_ON_MS }

/*
 * Why a removal no call of which may still land mustn't go on by itself: whoever confirmed it doesn't manage the family any
 * more, or confirmed it too long ago; as a code for stoppedWords. Null while it may.
 */
private fun lapsedFor(removal: FamilyOutbox.Removal, view: FamilyView, me: String): String? = when {
    !manages(view, me) -> "forbidden"
    tooLongAgo(removal) -> "too-long"
    else -> null
}

/* Said once of a removal let go of before it was made; `again` where the manager can still ask for it. */
internal fun notRemovedWords(who: String, family: String, again: Boolean) =
    "$who wasn’t removed from $family." + if (again) " Remove them again if you still want to." else ""

/*
 * A removal nobody was waiting on that stopped for good: whoever reads it has no sheet open, so it names whom it was about.
 * `said`: the server's own sentence, which for a plan they pay for is what to do about it.
 */
internal fun stoppedWords(who: String, family: String, code: String?, said: String? = null) = when {
    code == "ends-lapsed" -> endsLapsedWords(who)
    (code == "payer" || code == CONTINUE_FIRST) && said != null -> "${notRemovedWords(who, family, again = false)} $said"
    // What no other press mends before somebody else did something.
    code == "last-holder" -> "${notRemovedWords(who, family, again = false)} ${FamilySync.MANAGER_FIRST}"
    code == "organizer" -> "${notRemovedWords(who, family, again = false)} ${FamilySync.ORGANIZER_FIRST}"
    code == "root-mid-rotation" || code == "too-large" -> "${notRemovedWords(who, family, again = false)} ${callWords(CallAnswer(409, code, null, null), null, family)}"
    else -> notRemovedWords(who, family, again = code != "forbidden")
}
/* As a code for stoppedWords: a member's account changed, and only a manager's Continue, on the web, lets them back in. */
internal const val CONTINUE_FIRST = "continue-first"
fun endsLapsedWords(who: String) = "$who wasn’t removed: that would end a plan they pay for. Remove them again to confirm."

/* The server's answer that a removal can't be made; a failure of anything else on the way isn't one. */
private fun saidNo(error: Throwable): Boolean =
    error is GroupsApiError && error.code != null && error.status in 400..499 && !FamilySync.transient(error) && !removalWaits(error.code)

/* A server or a folder's key change that wants a newer HushOS, or a key change that waits for the folder's list of shares. */
private fun waitsForUpdate(error: Throwable): Boolean =
    (error is GroupsApiError && error.status == 426) || (error is com.hushos.app.data.drive.ApiError && error.status == 426) || error is WalkOutdated || error is WalkWaits

/*
 * The family's page on a phone whose account doesn't manage it now: removals confirmed before that are let go of, or they
 * would go on if it ever did again, and each is kept to be said once. One whose signed call may still land stays.
 */
fun FamilySync.letGoOfRemovals(summary: GroupSummary) {
    if (outbox.removals(userId, summary.id).isEmpty()) return
    exclusive(summary.id) {
        val view = (syncRevised(summary).state as? FamilyState.Accepted)?.view ?: return@exclusive
        if (manages(view, userId)) return@exclusive
        for (removal in outbox.removals(userId, summary.id).filter { !unresolved(summary.id, it) }) {
            // A call of it landed before the family could be read: they're out, or were let in again since.
            val words = when {
                !inFamily(view, removal.userId) -> if (removal.landed != null) removedWords(removal.first, summary.name) else null
                removal.landed == true -> null
                else -> lapsedFor(removal, view, userId)?.let { stoppedWords(removal.first, summary.name, it) }
            }
            if (words != null) outbox.keepEnd(userId, summary.id, KeptEnd(java.util.UUID.randomUUID().toString(), KeptEnd.SAID, words))
            outbox.dropRemoval(userId, summary.id, removal.userId)
        }
    }
}

/* The web's words for a removal kept for the next open. */
private fun keptForLater(family: String) =
    "This isn’t finished. HushOS carries on the next time you open $family."

/*
 * Every read the removal acts on is checked against the membership confirmed (`bound`): a person let in again elsewhere, or
 * whose entry another manager or their own account changed, is Changed (nothing staged over them), never removed unasked.
 * The builds check the very list the call is signed over.
 */
private class RemovalTurn(var removal: FamilyOutbox.Removal, val pressed: Boolean) {
    /* It failed with nothing said for good: the family couldn't be checked, or kept changing. */
    var undecided = false
    /* Why it failed for good, for what is said without its sheet (stoppedWords). */
    var code: String? = null

    fun unsure(words: String): RemovalEnd {
        undecided = true
        return RemovalEnd.Failed(words)
    }

    fun no(code: String?, words: String): RemovalEnd {
        this.code = code
        return RemovalEnd.Failed(words)
    }

    /*
     * Refused on this device, which is no answer of the server's. Someone else's account that changed is taken in only by
     * Continue: nothing here can go on by itself then.
     */
    fun refusedHere(refused: Rotated.Refused, family: String): RemovalEnd = when {
        refused.retry -> RemovalEnd.Pending(keptForLater(family))
        refused.continueFirst -> no(CONTINUE_FIRST, refused.words)
        else -> unsure(refused.words)
    }

    /*
     * A refusal of one of its calls: it waits where the server said "not yet", and one nobody waits on for longer
     * (removalWaits), or where no code says that the server refused it at all.
     */
    fun refused(words: String, code: String?, family: String, said: String? = null): RemovalEnd = when {
        removalGoesOn(code) -> RemovalEnd.Pending(keptForLater(family))
        code == null || removalWaits(code) -> unsure(words)
        else -> no(code, if (code == "payer") said ?: words else words)
    }
}

private fun FamilySync.removeInTurn(summary: GroupSummary, turn: RemovalTurn, names: (String) -> String?, onStep: (RemovalStep) -> Unit): RemovalEnd {
    val confirmed = turn.removal
    val userId = confirmed.userId
    val first = confirmed.first
    val demoteFirst = confirmed.demote
    val endsLapsed = confirmed.endsLapsed
    var removal by turn::removal
    // Every entry this turn stages is linked to its intent before it is written (stageCall's beforeKept), so the entry's end
    // for good retires the intent with it (sendKept's finish), and staging anew keeps it again.
    fun link(outboxId: String) {
        removal = removal.copy(outboxId = outboxId.lowercase())
        outbox.keepRemoval(this.userId, summary.id, removal)
    }
    fun entry(view: FamilyView) = view.members.firstOrNull { it.userId.equals(userId, ignoreCase = true) }
    fun requireBound(view: FamilyView) { entry(view)?.let { if (!removal.bound(it)) throw NotConfirmed(present = true) } }
    val groupId = summary.id
    val family = summary.name
    val named = { id: String -> if (id.equals(userId, ignoreCase = true)) first else names(id) }
    // A removal of them kept unanswered (a lock, a kill, no answer) goes first: never a second one signed beside it.
    for (kept in outbox.list(this.userId, groupId)) {
        when (val end = sendKept(summary, kept, only = ChainRoute.Remove(userId, emptyList()), names = named, goesOn = true)) {
            CallEnd.Other, CallEnd.Withheld, CallEnd.Stale -> {}
            // It landed, now or long ago: they may have been let in again since, and then only a press on the member list as
            // it is removes them (requireBound). Its landing retired the intent, and this press is a new one: kept again.
            CallEnd.Landed -> {
                val (now, stopped) = syncedView(summary, turn)
                if (now == null) return stopped!!
                if (!inFamily(now, userId)) return RemovalEnd.Removed
                requireBound(now)
                outbox.keepRemoval(this.userId, groupId, removal)
            }
            is CallEnd.Pending -> return RemovalEnd.Pending(keptForLater(family))
            // Refused as kept: a departure still to mark left is done below (staged anew); the rest is definite.
            is CallEnd.Refused -> when (end.code) {
                "left-due" -> {}
                "members-changed" -> return membersChanged(summary, turn)
                "ends-lapsed" -> return RemovalEnd.EndsLapsed(FamilyLapsedPlan.listIn(end.data))
                else -> return turn.refused(end.words, end.code, family, end.said)
            }
            CallEnd.OtherKeys -> return turn.unsure("Nothing was changed.")
            CallEnd.Wiped -> return RemovalEnd.Wiped
        }
    }
    var (view, stop) = syncedView(summary, turn)
    if (view == null) return stop!!
    if (!inFamily(view, userId)) return RemovalEnd.Changed
    // Going on by itself begins only once no call is left unresolved (resumeOutbox): nothing of it may still land.
    if (!turn.pressed) lapsedFor(removal, view!!, this.userId)?.let { return turn.no(it, stoppedWords(first, family, it)) }
    requireBound(view!!)
    /*
     * The departed marked left first (every folder rotated), then the removal; null when it goes on. If they are who is being
     * removed, marking them left is the whole removal. Not marked over a change kept unresolved (the staging gate): the
     * removal is pending, its intent kept, and goes on at the next open.
     */
    fun markFirst(departed: List<String>): RemovalEnd? {
        when (val marked = takeNewKeys(summary, null, departed, named, ::link, goesOn = true).sent) {
            is Rotated.Sent -> if (marked.end != CallEnd.Landed) return when (val m = marked.end) {
                is CallEnd.Pending -> RemovalEnd.Pending(keptForLater(family))
                // Another departure to mark first, or a plan busy for a moment: goes on at the next open.
                is CallEnd.Refused -> turn.refused(m.words, m.code, family, m.said)
                CallEnd.Wiped -> RemovalEnd.Wiped
                // Overtaken, or held: nothing definite about the removal; it goes on at the next open.
                else -> RemovalEnd.Pending(keptForLater(family))
            }
            is Rotated.Refused -> return turn.refusedHere(marked, family)
            Rotated.Wiped -> return RemovalEnd.Wiped
            Rotated.Waiting -> return RemovalEnd.Pending(keptForLater(family))
        }
        return if (departed.any { it.equals(userId, ignoreCase = true) }) RemovalEnd.Removed else null
    }
    // They left by themselves meanwhile: marking them left is the whole removal.
    // Nobody who doesn't manage the family is told who left: what comes next is refused in the server's words.
    (if (manages(view!!, this.userId)) others(groupId, userId).departed else emptyList()).takeIf { left -> left.any { it.equals(userId, ignoreCase = true) } }?.let { left ->
        return try {
            markFirst(left) ?: RemovalEnd.Removed
        } catch (_: RemovalFirst) {
            RemovalEnd.Pending(keptForLater(family))
        }
    }

    // Asked first, before anything changes: the plans they pay for that give nothing, which removing them ends. One not
    // confirmed yet stops here; one that can't be ended is said in the server's words.
    val plans = try {
        api.removalPreview(groupId, userId)
    } catch (error: GroupsApiError) {
        if (error.code == "payer") return turn.no(error.code, error.message ?: error.words)
        throw error
    }
    if (plans.any { it.id !in endsLapsed }) return RemovalEnd.EndsLapsed(plans)

    // With a departure waiting on a list that would keep them, the removal takes the role as well.
    if (demoteFirst && manages(view, userId) && !others(groupId, userId).together) {
        onStep(RemovalStep.DEMOTE)
        waitsForThem(summary, turn)?.let { return it }
        takeOwnKeys(summary, turn, named, ::link)?.let { return it }
        // The member list the demotion is staged over (callFor hands it to `before` right before the build).
        var stagedOver: FamilyView? = null
        when (val demoted = callFor(summary, userId, first, RoleOperation.TAKE, unchangedIsDone = true, before = { over -> requireBound(over); stagedOver = over },
            beforeKept = ::link) { revision, kems ->
            // The member list version this demotion takes if it lands (the core's next roster: its entry's since), kept before
            // it is staged. Never the chain's revision, which a standalone succession moves past the member list's version.
            removal = removal.copy(demoted = removal.confirmed?.demotedAt(stagedOver!!.rosterVersion.toLong() + 1))
            outbox.keepRemoval(this.userId, groupId, removal)
            ledger.rolesBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), groupId, revision, userId, MembersRole.TAKE, kems)
        }) {
            RoleEnd.Landed -> {}
            is RoleEnd.Pending -> return RemovalEnd.Pending(keptForLater(family))
            // A refusal that said nothing definite (the family couldn't be checked, kept changing) waits for the next open.
            is RoleEnd.Refused -> return if (demoted.retry) RemovalEnd.Pending(keptForLater(family)) else turn.refused(demoted.words, demoted.code, family)
            is RoleEnd.Waiting -> return RemovalEnd.Pending(keptForLater(family))
            RoleEnd.Wiped -> return RemovalEnd.Wiped
        }
        // Read again: the view from before would still say they manage the family.
        syncedView(summary, turn).let { (now, stopped) -> view = now ?: return stopped!! }
        if (!inFamily(view!!, userId)) return RemovalEnd.Changed
        requireBound(view!!)
    }

    onStep(RemovalStep.HOLD)
    val placed = placeHold(summary, turn, view!!)
    if (placed != null) return placed

    // Finish: a walk running in a folder would make the removal answer `rotating`, and one that re-keyed anything can't be
    // taken over. Said as a step only when one was running.
    var finishing = false
    fun finishWalks(): RemovalEnd? {
        syncedView(summary, turn).let { (now, stopped) -> view = now ?: return stopped!! }
        if (!inFamily(view!!, userId)) return RemovalEnd.Changed
        requireBound(view!!)
        for (area in view!!.areas) {
            val running = area.rotation ?: continue
            // A run whose fields didn't read is walked by nobody: the server's `rotating` answer names it in full, and the outbox walks it then.
            if (running.nodeId.isEmpty()) continue
            if (!finishing) onStep(RemovalStep.FINISH)
            finishing = true
            // Placed again before each folder's walk: walks of large folders add up past the hold's 15 minutes.
            placeHold(summary, turn, view!!)?.let { return it }
            walkToFinish(groupId, WalkTarget(area.workspaceId, running.id, running.nodeId, running.targetEpoch))
        }
        return null
    }
    finishWalks()?.let { return it }

    onStep(RemovalStep.REMOVE)
    // Found with other keys than the list names while the departed were being marked left: from then on they go on that list.
    var changedKeys = false
    repeat(MAX_REBUILDS) {
        // Whoever left and isn't marked left goes first: what the folders list for them now must never be taken as seen while
        // they were in. Their marking starts a key change in every folder, finished as any running one is.
        // Not where the one being removed has other keys now (`together`): the removal itself marks whoever left then, and
        // what is on those lists isn't counted as seen.
        val others = others(groupId, userId, changedKeys)
        if (others.departed.isNotEmpty() && !others.together) {
            try {
                markFirst(others.departed)?.let { return it }
            } catch (first: RemovalFirst) {
                if (userId.lowercase() !in first.people) return RemovalEnd.Pending(keptForLater(family))
                changedKeys = true
                return@repeat
            }
            finishWalks()?.let { return it }
        }
        // Placed again right before the folders are read: a long finish must not let it lapse while the epochs are drawn.
        // What they shared until the hold outlives them: seen then, while the member list still has them, and nothing more
        // of theirs can be listed. Read before the removal is built, whose carries go by this phone's mark; a read so long
        // that the hold may have lapsed during it is done again under a new one.
        var looked = Looked.UNKNOWN
        for (look in 1..MAX_LOOKS) {
            // Counted from before it is asked: the server's own count starts before its answer gets here.
            val held = now()
            placeHold(summary, turn, view!!)?.let { return it }
            if (others.together) break
            // Kept as seen only while that hold is counted on: a look that outlasted every one counts for nothing and stops nothing.
            looked = seeFamilyShares(groupId, view!!) { java.time.Duration.between(held, now()) < HOLD_LASTS }
            if (looked == Looked.CHANGED || java.time.Duration.between(held, now()) < HOLD_LASTS) break
        }
        // Someone left, or the member list moved, while they were read: nothing was kept, so it goes round again from the
        // family as it is now.
        if (looked == Looked.CHANGED) {
            finishWalks()?.let { return it }
            return@repeat
        }
        val left = if (others.together) others.departed else emptyList()
        val sent = try {
            rotatingCall(summary, named, ::link, goesOn = true, listsKeys = true) { signedOver, revision, identities ->
                if (!inFamily(signedOver, userId)) throw NotConfirmed(present = false)
                requireBound(signedOver)
                val call = takingKeys(groupId, signedOver, identities, left + userId) { members, history ->
                    ledger.removalBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), groupId, revision, userId, gatherLive(groupId), endsLapsed,
                        AlsoOnList(left, members, history), vault.accountKeyVersion(), identities.kems())
                }
                if (call is RosterCall.NeedsCheck) throw ContinueFirst(accountChanged(call.userIds.singleOrNull()?.let(named)))
                call
            }
        } catch (_: RemovalFirst) {
            return RemovalEnd.Pending(keptForLater(family))
        }
        val end = when (sent) {
            is Rotated.Refused -> return turn.refusedHere(sent, family)
            Rotated.Wiped -> return RemovalEnd.Wiped
            Rotated.Waiting -> return RemovalEnd.Pending(keptForLater(family))
            is Rotated.Sent -> sent
        }
        when (val call = end.end) {
            CallEnd.Landed -> return RemovalEnd.Removed
            is CallEnd.Pending -> return RemovalEnd.Pending(keptForLater(family))
            CallEnd.Wiped -> return RemovalEnd.Wiped
            CallEnd.OtherKeys, CallEnd.Other, CallEnd.Withheld -> return turn.unsure("Nothing was changed.")
            // Another manager's change landed first: built again over it.
            CallEnd.Stale -> {}
            is CallEnd.Refused -> when (call.code) {
                // Someone left while it was built: marked left on the next round, before the removal or with it.
                "left-due" -> {}
                "members-changed" -> return membersChanged(summary, turn)
                "ends-lapsed" -> return RemovalEnd.EndsLapsed(FamilyLapsedPlan.listIn(call.data))
                else -> return turn.refused(call.words, call.code, family, call.said)
            }
        }
        syncedView(summary, turn).let { (now, stopped) -> view = now ?: return stopped!! }
        if (!inFamily(view!!, userId)) return RemovalEnd.Removed
        requireBound(view!!)
    }
    return turn.unsure("$family kept changing. Try again in a moment.")
}

/* How often a removal reads the folders' lists under a new hold, and how long one is counted on (the server's 15 minutes, less a margin). */
private const val MAX_LOOKS = 3
private val HOLD_LASTS: java.time.Duration = java.time.Duration.ofMinutes(10)

/*
 * Beside a removal: who left and isn't marked left yet. A list that keeps the one being removed gives them the folders' new
 * keys, so theirs would have to be judged; nobody accepts someone's keys to remove them. With new keys of theirs, one list
 * therefore marks the departed and removes them (`together`).
 */
private class Others(val departed: List<String>, val together: Boolean)

/* As route 3 says (`changed`: known already to have other keys): no answer throws, and the removal waits. */
private fun FamilySync.others(groupId: String, removed: String, changed: Boolean = false): Others {
    val due = api.managersDue(groupId)
    val departed = due.markLeft
    val theirs = changed || due.foldIn.any { it.equals(removed, ignoreCase = true) }
    return Others(departed, together = departed.isNotEmpty() && theirs && departed.none { it.equals(removed, ignoreCase = true) })
}

/* The hold placed (or placed again); null when it holds, else what the removal says instead. */
private fun FamilySync.placeHold(summary: GroupSummary, turn: RemovalTurn, view: FamilyView): RemovalEnd? = try {
    api.hold(summary.id, turn.removal.userId)
    null
} catch (error: GroupsApiError) {
    val userId = turn.removal.userId
    when (error.code) {
        // Not offered to be stopped managing first where that can't land either: someone else left, and marking them left
        // needs the folders this manager is kept from meanwhile.
        "held" -> RemovalEnd.Held(whoHolds(summary.id), manages(view, userId) && !others(summary.id, userId).together)
        "members-changed" -> membersChanged(summary, turn)
        else -> when {
            error.isNotMember -> throw error
            // No answer, or the server's for now (a timeout, throttling, an outage, an update): the removal goes on at the next open.
            FamilySync.transient(error) || waitsForUpdate(error) -> RemovalEnd.Pending(keptForLater(summary.name))
            else -> {
                turn.undecided = !saidNo(error)
                turn.no(error.code, callWords(CallAnswer(error.status, error.code, null, error.message), null, summary.name))
            }
        }
    }
}

/*
 * The server's `members-changed`, said as what the family is now (read again, so the page shows it too): the account let go
 * of (not-member) is Wiped, the person no longer in it is Changed, and anything else (still in, or a read that didn't answer)
 * is Moved, never "no longer in the family" about someone who is.
 */
private fun FamilySync.membersChanged(summary: GroupSummary, turn: RemovalTurn): RemovalEnd {
    val userId = turn.removal.userId
    val view = when (val state = syncRevised(summary).state) {
        FamilyState.Wiped -> return RemovalEnd.Wiped
        is FamilyState.Accepted -> state.view
        else -> null
    }
    val now = view?.members?.firstOrNull { it.userId.equals(userId, ignoreCase = true) }
    if (view != null && now == null) return RemovalEnd.Changed
    // Not read, or still as confirmed: nothing says that this removal mustn't be made.
    turn.undecided = now == null || turn.removal.bound(now)
    // They left a moment ago: the next look marks them left.
    val left = view != null && others(summary.id, userId).departed.any { it.equals(userId, ignoreCase = true) }
    return if (left) RemovalEnd.Pending(keptForLater(summary.name)) else RemovalEnd.Moved
}

/* Who holds this manager, from route 3's `due.holds` (listed to every holder); null when unknown: nobody is named on a guess. */
private fun FamilySync.whoHolds(groupId: String): String? = try {
    val mine = api.group(groupId).due?.holds.orEmpty().filter { it.userId.equals(userId, ignoreCase = true) }
    mine.singleOrNull()?.heldBy
} catch (error: Exception) {
    // Not-member is the account's removal (notMemberLetsGo wipes), and a lost session is lost; any other failure only
    // leaves the holder unnamed.
    if (error is NotAuthenticated || (error is GroupsApiError && error.isNotMember)) throw error
    null
}

/* What taking members' new keys came to; `unlinked`: whoever no signed link leads to from the keys listed stopped it. */
private class NewKeys(val sent: Rotated, val unlinked: Boolean = false)

/* Someone whose keys were made anew: only a manager's Continue takes them back in, before anything that needs their keys. */
internal fun accountChanged(first: String?) = "${first?.let { "$it’s" } ?: "Someone’s"} account changed. Press Continue first, then try again."

/* The most people whose new keys one call takes: each is owed every folder's key in it (256 grants a call, 50 folders at most), as on the web. */
private const val NEW_KEYS_PER_CALL = 5

/*
 * Whose new keys each call takes: this account's own in the first, since a later one is signed with the keys that one names,
 * and with it whoever is `owed` a folder's key. The server takes no member list while one is owed to somebody the call has
 * none for, and it can be sealed to the listed keys alone.
 */
internal fun newKeysCalls(due: List<String>, me: String, owed: Set<String> = emptySet()): List<List<String>> {
    val (first, rest) = due.sortedByDescending { it.equals(me, ignoreCase = true) }.partition { it.equals(me, ignoreCase = true) || it in owed }
    val beside = (NEW_KEYS_PER_CALL - first.size).coerceAtLeast(0)
    return (listOf(first + rest.take(beside)) + rest.drop(beside).chunked(NEW_KEYS_PER_CALL)).filter { it.isNotEmpty() }
}

/*
 * The calls that take the new keys route 3 names, or `only` those of some and of whoever has to go with them. None while a
 * folder's key is owed to somebody whose new keys can't be taken here (Continue, or a removal, comes first), or everyone's
 * have to go at once and somebody's can't: the server would take none of them.
 */
internal fun FamilySync.newKeysCalls(groupId: String, due: GroupDetail.Due, only: Set<String>? = null): List<NewKeysCall> {
    val taken = newKeysDue(groupId, due)
    val owed = due.grants.map { it.userId }.toSet()
    if (due.foldIn.any { (it in owed || allAtOnce(groupId, due)) && it !in taken }) return emptyList()
    return newKeysCalls(taken.filter { only == null || it in only || it in owed }, userId.lowercase(), owed).map { NewKeysCall(it, owed intersect it.toSet()) }
}

/*
 * Whoever is owed a folder's key and has new keys the member list doesn't name, where `call` neither brings it nor replaces
 * or deletes the folder: the server takes no such list, and nobody can be given the key before the list names theirs, so it
 * would be kept here for good.
 */
internal fun keepsWaiting(due: GroupDetail.Due, call: com.hushos.core.StagedCall): Set<String> {
    val sent = org.json.JSONObject(call.body)
    fun rows(key: String) = sent.optJSONArray(key)?.let { list -> (0 until list.length()).map(list::getJSONObject) }.orEmpty()
    val brought = rows("grants").mapTo(HashSet()) { it.getString("workspaceId").lowercase() to it.getString("granteeUserId").lowercase() }
    val settled = (rows("rotations") + listOfNotNull(sent.optJSONObject("rotation"))).mapTo(HashSet()) { it.getString("workspaceId").lowercase() }
    (call.route as? ChainRoute.Delete)?.let { settled += it.workspaceId.lowercase() }
    return due.grants.filter { it.workspaceId !in settled && (it.workspaceId to it.userId) !in brought && it.userId in due.foldIn }.mapTo(HashSet()) { it.userId }
}

/*
 * Who holds up this account's own new keys: somebody owed a folder's key goes on that list with them, and only Continue takes
 * theirs in. Until then it can sign no member list or invitation, since the list names its keys from before.
 */
internal fun FamilySync.heldUpBy(groupId: String, due: GroupDetail.Due): Set<String> =
    if (due.foldIn.none { it.equals(userId, ignoreCase = true) }) emptySet() else accountsChanged(groupId, due, due.grants.map { it.userId }.toSet())

/* Of `people`, whom only Continue takes in; of the whole family where everyone's new keys go at once. */
internal fun FamilySync.accountsChanged(groupId: String, due: GroupDetail.Due, people: Set<String>): Set<String> =
    accountsChanged(groupId) intersect (if (allAtOnce(groupId, due)) due.foldIn.map { it.lowercase() }.toSet() else people)

/*
 * Whether the first list takes everyone's new keys: this account's own, and those of whoever is owed a folder's key, go on
 * it together, and one call has too few grants for all of theirs (takeNewKeys).
 */
internal fun FamilySync.allAtOnce(groupId: String, due: GroupDetail.Due): Boolean {
    val owed = due.grants.map { it.userId.lowercase() }.toSet()
    return tooMany(groupId, due.foldIn.count { it.equals(userId, ignoreCase = true) || it.lowercase() in owed })
}
internal fun FamilySync.tooMany(groupId: String, people: Int) = people * liveAreas(groupId).orEmpty().size > grantsPerCall

/* One call's: whose new keys it takes, and whoever of them is owed a folder's key, which it has to bring. */
internal class NewKeysCall(val people: List<String>, val owed: Set<String> = emptySet())

/*
 * Members' new keys taken into the member list (route 7, the web's foldIn), each only where their own signed link leads from
 * the keys it names, or for one of `continued` where this account's own pin has the keys served (Continue). The same call has
 * the family's key for the managers among them.
 *
 * `some`: whose. Null takes those of everyone who stays, as a list that gives the folders new keys must, so each gets them
 * under the keys they have: one that marks `userIds` left (the web's markDepartedLeft: a 409 left-due, or route 3's
 * `due.markLeft`), with the succession when one managed the family, or lets `continued` back in.
 */
private fun FamilySync.takeNewKeys(summary: GroupSummary, some: List<String>?, userIds: List<String> = emptyList(), names: (String) -> String? = { null },
    beforeKept: (String) -> Unit = {}, goesOn: Boolean = false, continued: Continued = Continued(), owed: Set<String> = emptySet()): NewKeys {
    val left = userIds.map { it.lowercase() }
    val ids = continued.ids
    var unlinked = false
    val sent = rotatingCall(summary, names, beforeKept, goesOn, listsKeys = true) { view, revision, identities ->
        continued.checked?.let { pin ->
            val id = pin.userId.lowercase()
            if (id !in left && inFamily(view, id) && identities[id]?.identity != null && !fits(pin.commitment, identities[id]?.commitment)) throw NotTheCheckedKeys()
        }
        val call = try {
            // Continue takes in all of them at once or nobody, so all are offered it, owed a folder's key or not. A call made
            // without somebody who is owed one could never land, so none is.
            val waiting = if (some == null) emptySet() else accountsChanged(summary.id)
            // More people than a call has grants for over every folder: everyone's new keys at once, and a new key for each
            // folder. Its grants that don't fit go after it, which a present key's can't.
            val tooMany = tooMany(summary.id, some?.size ?: 0)
            if (waiting.any { it in owed }) RosterCall.NeedsCheck(waiting.sorted())
            else takingKeys(summary.id, view, identities, left, some.takeUnless { tooMany }, ids) { members, history ->
                if (members.isEmpty() && left.isNotEmpty()) ledger.markLeftBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision,
                    left, gatherLive(summary.id), vault.accountKeyVersion(), identities.kems())
                else ledger.newKeysBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), history, summary.id, revision, members, ids, left,
                    if (left.isEmpty() && ids.isEmpty() && !tooMany) emptyList() else gatherLive(summary.id), vault.accountKeyVersion(), identities.kems())
            }
        } catch (refused: CoreException) {
            throw lookupToSay(refused.message, continued.failed) { identities[it]?.commitment }?.let { StageRefused(FamilyWords.error(it)) } ?: refused
        }
        if (call is RosterCall.NeedsCheck) {
            unlinked = true
            throw ContinueFirst(accountChanged(call.userIds.singleOrNull()?.let(names)))
        }
        call
    }
    return NewKeys(sent, unlinked)
}

/*
 * Whom Continue lets back in (`ids`), whose lookup failed, by user id, and the pin whose keys, just checked, are the only
 * ones its person may come back with.
 */
private class Continued(val ids: List<String> = emptyList(), val failed: Map<String, FailedLookup> = emptyMap(), val checked: ContactPin? = null)

/* A lookup that failed, with the commitment of the pin this account keeps of that person: null for none. */
internal class FailedLookup(val error: Exception, val pinned: String?)

/* HushOS serves other keys for them than the ones just checked. */
private class NotTheCheckedKeys : Exception("other keys than the checked ones")

/* The core's refusals of a member whose pin is missing, or isn't of the keys HushOS serves (NOT_CHECKED, NOT_THE_PINNED_KEYS). */
private val PIN_REFUSED = setOf("Check their words first.", "These are not the keys whose words were checked.")

/* Whether a pin is of the keys served: both as key commitments, null for none. */
private fun fits(pinned: String?, served: String?) = pinned != null && pinned == served

/*
 * The failed lookup to say in place of the core's `refusal`: the one that left a pin which isn't of the keys `served` (the
 * reason the list was refused). Null for any other refusal, which is said in its own words.
 */
internal fun lookupToSay(refusal: String?, failed: Map<String, FailedLookup>, served: (String) -> String?): Exception? =
    if (refusal !in PIN_REFUSED) null else failed.entries.firstOrNull { (id, lookup) -> !fits(lookup.pinned, served(id)) }?.value?.error

/*
 * The one place that works out whom Continue is for (the web's offerContinue): it takes in everybody in the family whose
 * present keys no signed link leads to, or nobody, so whoever finds that a change waits for it has all of them looked for
 * here, from the list and the keys that change is made from. They replace whoever was found before, each with the entry
 * `view` has for them (its key commitment). Somebody a removal kept here is about is among them, and offered once it ends
 * (accountsChanged).
 */
internal fun FamilySync.lookForUnlinked(groupId: String, view: FamilyView, identities: Map<String, MemberIdentity>) {
    val changed = view.members.filter { it.commitment != identities[it.userId.lowercase()]?.commitment }.associate { it.userId.lowercase() to it.commitment }
    val keys = changed.keys.mapNotNull { identities[it]?.memberKeys }
    val unlinked = if (keys.isEmpty()) emptyList() else ledger.unlinkedMembers(groupId, keys)
    if (unlinked.isEmpty()) unlinkedKeys.remove(groupId) else unlinkedKeys[groupId] = unlinked.map { it.lowercase() }.associateWith { changed[it] }
}

/* The same where no call is made: the family and the keys read now. False where the family couldn't be read, and nothing was looked for. */
internal fun FamilySync.lookForUnlinked(summary: GroupSummary): Boolean {
    val view = (syncRevised(summary).state as? FamilyState.Accepted)?.view ?: return false
    lookForUnlinked(summary.id, view, fetchIdentities(summary.id))
    return true
}

/* Whom Continue is offered for: not somebody a removal kept here is about, which goes first. */
fun FamilySync.accountsChanged(groupId: String): Set<String> = unlinkedKeys[groupId]?.keys.orEmpty() - removing(groupId)

/*
 * The new keys of `calls` on the list before another change goes over it, in its turn (the web's listNewKeys): a folder's key
 * and the family's are sealed to the keys an entry names, and this account signs with those. Whoever no signed link reaches
 * stays as they are, and a refused call leaves the change to fail or go through over the list there is; one kept unanswered
 * holds it, and one another change got ahead of is worked out anew.
 */
internal fun FamilySync.listNewKeys(summary: GroupSummary, calls: List<NewKeysCall>): ListingStop? {
    for (call in calls) {
        val taken = takeNewKeys(summary, call.people, owed = call.owed)
        if (taken.unlinked && call.owed.isNotEmpty()) return null
        if (taken.unlinked) continue
        val sent = taken.sent
        // Everyone's keys are the listed ones by now: another manager's device took them.
        if (sent is Rotated.Refused && sent.words == UNCHANGED) continue
        if (sent == Rotated.Wiped || (sent is Rotated.Sent && sent.end == CallEnd.Wiped)) return ListingStop.WIPED
        if (outbox.list(userId, summary.id).isNotEmpty()) return ListingStop.WAITING
        if (sent is Rotated.Sent && sent.end == CallEnd.Stale) return ListingStop.AGAIN
        if (sent !is Rotated.Sent || sent.end != CallEnd.Landed) return null
    }
    return null
}

/* `AGAIN`: the list there is by now is another one than the calls were made for. */
internal enum class ListingStop { WAITING, WIPED, AGAIN }

/* What Continue on "Sam's account changed" came to; `lostRole`: whoever managed the family and doesn't now; `left`: who had left meanwhile. */
sealed interface LetBackIn {
    data class Landed(val lostRole: List<FamilyMemberRef>, val left: List<FamilyMemberRef> = emptyList()) : LetBackIn
    /* The list has their keys, and no answer to the read after it says who is on it. */
    data object Unconfirmed : LetBackIn
    /* Saved here, or refused, with why. */
    data class Said(val words: String) : LetBackIn
    /* HushOS serves other keys by now than the ones checked: nothing moved, and Continue is still offered. */
    data object OtherKeys : LetBackIn
    data object Wiped : LetBackIn
}

/*
 * Continue on the family page (the web's continueMembers): the keys HushOS serves for each of `people` now become this
 * account's own pin of them, unless it has those already, checked or not; then one member list takes them back in over those
 * pins, every folder's keys replaced. Everyone else's new keys that a signed link leads to go on it too, and whoever left.
 * A manager keeps the family only over a checked pin (the core's rule). `trustMoved` once a pin did, whatever the list comes to.
 *
 * `checked`: the pin They match just made of the only one of them. They come back over those keys and no others, no pin moves.
 */
fun FamilySync.letBackIn(summary: GroupSummary, people: List<FamilyMemberRef>, names: (String) -> String? = { null }, checked: ContactPin? = null,
    trustMoved: () -> Unit = {}): LetBackIn {
    val (back, stopped) = exclusive(summary.id) {
        notMemberLetsGo(summary.id, { emptyList<FamilyMemberRef>() to LetBackIn.Wiped }) { comingBack(summary, people) }
    }
    if (stopped != null) return stopped
    // Outside the family's turn: it saves the settings. A pin that can't be moved, in the settings and on this phone, stops all of it.
    val failed = LinkedHashMap<String, FailedLookup>()
    val trust = vault.memory.generation.get()
    try {
        if (checked == null) for (person in back) pinServed(person)?.let { failed[person.userId.lowercase()] = it }
    } finally {
        // Every pin written moves it.
        if (vault.memory.generation.get() != trust) trustMoved()
    }
    val ids = people.map { it.userId.lowercase() }
    return exclusive(summary.id) {
        notMemberLetsGo(summary.id, { LetBackIn.Wiped }) {
            repeat(3) {
                val before = (syncRevised(summary).state as? FamilyState.Accepted)?.view
                if (before != null && !manages(before, userId)) return@notMemberLetsGo LetBackIn.Said(MANAGERS_ONLY)
                val left = api.managersDue(summary.id).markLeft
                val taken = try {
                    takeNewKeys(summary, null, left, names, continued = Continued(ids, failed, checked))
                } catch (_: RemovalFirst) {
                    return@notMemberLetsGo LetBackIn.Said(earlierWaiting(summary.name))
                } catch (_: NotTheCheckedKeys) {
                    return@notMemberLetsGo LetBackIn.OtherKeys
                }
                // Said by the list as it is then, and by nothing else: another manager may have changed it meanwhile.
                fun landed(): LetBackIn {
                    unlinkedKeys.computeIfPresent(summary.id) { _, held -> (held - ids.toSet()).takeIf { it.isNotEmpty() } }
                    val after = when (val state = syncRevised(summary).state) {
                        is FamilyState.Accepted -> state.view
                        FamilyState.Wiped -> return LetBackIn.Wiped
                        else -> return LetBackIn.Unconfirmed
                    }
                    val (stayed, out) = people.partition { inFamily(after, it.userId) }
                    return LetBackIn.Landed(stayed.filter { before != null && manages(before, it.userId) && !manages(after, it.userId) }, out)
                }
                when (val sent = taken.sent) {
                    is Rotated.Sent -> when (val end = sent.end) {
                        CallEnd.Landed -> return@notMemberLetsGo landed()
                        is CallEnd.Pending -> return@notMemberLetsGo LetBackIn.Said("Saved on this device. ${end.reason}")
                        is CallEnd.Refused -> return@notMemberLetsGo LetBackIn.Said(end.words)
                        CallEnd.Wiped -> return@notMemberLetsGo LetBackIn.Wiped
                        else -> {}
                    }
                    is Rotated.Refused -> return@notMemberLetsGo when {
                        // Nobody's keys are other ones than the list names by now.
                        sent.words == UNCHANGED -> landed()
                        else -> LetBackIn.Said(sent.words)
                    }
                    Rotated.Wiped -> return@notMemberLetsGo LetBackIn.Wiped
                    Rotated.Waiting -> return@notMemberLetsGo LetBackIn.Said(earlierWaiting(summary.name))
                }
            }
            LetBackIn.Said("${summary.name} keeps changing. Try again in a moment.")
        }
    }
}

/*
 * Whom Continue can let back in, looked at before anybody's pin moves, or what it says instead: only a manager's Continue
 * does, a removal waiting on this phone goes first, and whoever is out of the family keeps the pin this account has of them.
 * The turn after it looks again, for what changed meanwhile.
 */
private fun FamilySync.comingBack(summary: GroupSummary, people: List<FamilyMemberRef>): Pair<List<FamilyMemberRef>, LetBackIn?> {
    fun stop(end: LetBackIn) = emptyList<FamilyMemberRef>() to end
    repeat(4) {
        val view = when (val state = syncRevised(summary).state) {
            is FamilyState.Accepted -> state.view
            FamilyState.Wiped -> return stop(LetBackIn.Wiped)
            else -> return stop(LetBackIn.Said(couldntCheck(summary, state)))
        }
        if (!manages(view, userId)) return stop(LetBackIn.Said(MANAGERS_ONLY))
        val read = api.group(summary.id)
        // Who left is told for the very list accepted here: one marked left between the two reads would be in neither.
        if (read.headVersion != view.rosterVersion.toLong()) return@repeat
        val due = read.managersDue
        val back = people.filter { person -> inFamily(view, person.userId) && due.markLeft.none { it.equals(person.userId, ignoreCase = true) } }
        // The list takes everybody's new keys, so a removal of anybody who has some stops it.
        val taken = (back.map { it.userId } + due.foldIn).mapTo(HashSet()) { it.lowercase() }
        if (removing(summary.id).any { it in taken }) return stop(LetBackIn.Said(earlierWaiting(summary.name)))
        return back to null
    }
    return stop(LetBackIn.Said("${summary.name} keeps changing. Try again in a moment."))
}

private fun couldntCheck(summary: GroupSummary, state: FamilyState) =
    (state as? FamilyState.Failed)?.words ?: "Couldn’t check ${summary.name}. Try again."

/*
 * The keys HushOS serves for `person` now as this account's own pin of them, unless it has those already, checked or not. A
 * lookup that failed comes back and the pin stays, unless this phone holds other keys for them than that pin names: that is
 * thrown, and so is whatever stops the pin's move.
 */
private fun FamilySync.pinServed(person: FamilyMemberRef): FailedLookup? {
    val contact = try {
        Auth.lookupContact(vault.context, person.email, vault.api.session).also {
            if (!it.userId.equals(person.userId, ignoreCase = true)) throw ContactProblem.otherAccount()
        }
    } catch (error: Exception) {
        if (error is NotAuthenticated || error is kotlinx.coroutines.CancellationException) throw error
        val standing = vault.guardedStandings()[person.userId.lowercase()]
        if (standing?.second?.changed == true) throw error
        return FailedLookup(error, standing?.first?.commitment)
    }
    val found = vault.standingWith(contact)
    val change = when {
        found.changed -> AccountChange(found.contact.userId, person.name, person.email)
        found.pinned == null -> (vault.addContact(person.email, writer = person.userId, firstSeen = "family") as? Added.Changed)?.change
        else -> null
    }
    change?.let { vault.continueWith(it) }
    return null
}

/*
 * The one being removed has new keys and is owed a folder's, or everyone's new ones go at once: no list lands before one that takes those in, and a removal
 * kept here holds that one up. It ends, and the next check lists them, or offers Continue.
 */
private fun FamilySync.waitsForThem(summary: GroupSummary, turn: RemovalTurn): RemovalEnd? {
    val person = turn.removal.userId.lowercase()
    val due = api.managersDue(summary.id)
    if (due.foldIn.none { it.equals(person, ignoreCase = true) } ||
        (due.grants.none { it.userId.equals(person, ignoreCase = true) } && !allAtOnce(summary.id, due))) return null
    lookAgain(summary, turn)?.let { return it }
    if (unlinkedKeys[summary.id]?.containsKey(person) == true) return turn.no(CONTINUE_FIRST, api.group(summary.id).changedWords(setOf(person)))
    return turn.no(null, "Something went wrong. Try again in a moment.")
}

/*
 * This account's own new keys on the member list, with whoever has to go with them, before a call that takes nobody's in:
 * whoever signs one signs with the keys the list names. Null once it names them; until then the removal waits, but for the
 * server's no to that call. The call is the removal's (`link`), so a no heard of later ends it too.
 */
private fun FamilySync.takeOwnKeys(summary: GroupSummary, turn: RemovalTurn, names: (String) -> String?, link: (String) -> Unit): RemovalEnd? {
    fun due() = api.managersDue(summary.id).takeIf { due -> due.foldIn.any { it.equals(userId, ignoreCase = true) } }
    val due = due() ?: return null
    fun waits(): RemovalEnd {
        lookAgain(summary, turn)?.let { return it }
        val asked = heldUpBy(summary.id, due)
        return if (asked.isEmpty()) RemovalEnd.Pending(keptForLater(summary.name)) else turn.no(CONTINUE_FIRST, accountChanged(asked.singleOrNull()?.let(names)))
    }
    val call = newKeysCalls(summary.id, due, setOf(userId.lowercase())).firstOrNull() ?: return waits()
    val sent = takeNewKeys(summary, call.people, names = names, beforeKept = link, goesOn = true, owed = call.owed).sent
    val end = (sent as? Rotated.Sent)?.end
    return when {
        end == CallEnd.Landed -> null
        sent == Rotated.Wiped || end == CallEnd.Wiped -> RemovalEnd.Wiped
        end is CallEnd.Refused && !removalWaits(end.code) -> turn.refused(end.words, end.code, summary.name, end.said)
        // Another manager's phone may have taken them.
        due() == null -> null
        end is CallEnd.Refused -> turn.refused(end.words, end.code, summary.name, end.said)
        else -> waits()
    }
}

/*
 * A list would take in the keys of someone whose removal a manager confirmed on this phone (`people`): that removal goes
 * first, and nothing is staged. Their entry stays the one it was confirmed over.
 */
private class RemovalFirst(val people: Set<String>) : Exception("a removal goes first")

/* Whom the removals kept on this phone are about, by lowercase user id. One that can't be read throws, never read as none. */
internal fun FamilySync.removing(groupId: String): Set<String> = outbox.removals(userId, groupId).mapTo(HashSet()) { it.userId.lowercase() }

/*
 * `identities` is the one answer of route 6 the call is made from: whose keys are other ones than `view` names, those keys,
 * their signature and the ML-KEM keys are all of the same moment. Of whoever stays once `going` are off the list, `some`,
 * or by default everyone, since a list that gives the folders new keys needs them all, and `continued`. Someone asked for
 * and missing in it is no answer.
 */
private fun FamilySync.takingKeys(groupId: String, view: FamilyView, identities: Map<String, MemberIdentity>, going: List<String>, some: List<String>? = null,
    continued: List<String> = emptyList(), build: (List<MemberKeys>, List<IdentityEnvelope>) -> RosterCall): RosterCall {
    fun unanswered(): Nothing = throw FamilyFailure(GroupsApiError.NO_ANSWER, unanswered = true)
    val gone = going.mapTo(HashSet()) { it.lowercase() }
    val staying = view.members.filter { it.userId.lowercase() !in gone }.associate { it.userId.lowercase() to it.commitment }
    val moved = some?.filter { it in staying } ?: staying.keys.filter { id ->
        val served = identities[id]?.takeIf { it.identity != null } ?: unanswered()
        staying[id] == null || staying[id] != served.commitment
    }
    val changed = (moved + continued.filter { it in staying }).distinct()
    val first = removing(groupId).intersect(changed.toSet())
    if (first.isNotEmpty()) throw RemovalFirst(first)
    val members = changed.map { identities[it]?.memberKeys ?: unanswered() }
    // This account's own: the list names its earlier keys, which sign the one that takes the new ones. Replaced on another
    // device, they are opened here first, and the ledger with them: this phone may still hold the earlier ones.
    val history = if (userId.lowercase() !in changed) emptyList() else {
        if (vault.servedIdentityKeys().kemPublicKey != identities[userId.lowercase()]?.identity?.kemPublicKey) unanswered()
        vault.prepareLedger()
        Auth.identityHistory(vault.context, vault.api.session)
    }
    return build(members, history)
}

/* What a folder's deletion or key replacement came to. */
sealed interface FolderEnd {
    data object Landed : FolderEnd
    data class Pending(val words: String) : FolderEnd
    /* `waiting`: more files wait in it, sent through links, than was told. */
    data class Refused(val words: String, val waiting: FilesWaiting? = null) : FolderEnd
    data object Wiped : FolderEnd
}

/*
 * Delete family folder (the web's deleteFamilyFolder, groups design 2.10): the folder's tombstone on the member list, its own
 * change, kept and sent. A deletion of it kept unanswered goes first; another manager's change (`stale`) is built over.
 * `waiting`: what the question said waits in it, sent through links. It is kept with the change, so one sent again later still
 * says what was told, and a kept one goes with its own: refused for what came since, it is dropped and the question asked again.
 */
fun FamilySync.deleteFolder(summary: GroupSummary, workspaceId: String, waiting: List<com.hushos.core.WaitingTold> = emptyList()): FolderEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { FolderEnd.Wiped }) {
        val ws = workspaceId.lowercase()
        for (kept in outbox.list(userId, summary.id)) {
            when (val end = sendKept(summary, kept, only = ChainRoute.Delete(ws))) {
                CallEnd.Other, CallEnd.Stale -> {}
                else -> return@notMemberLetsGo folderEnd(end, summary.name) ?: FolderEnd.Landed
            }
        }
        repeat(3) {
            when (val sent = rotatingCall(summary, { null }) { _, revision, identities ->
                ledger.areaDeleteBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, ws, waiting, identities.kems())
            }) {
                is Rotated.Refused -> return@notMemberLetsGo FolderEnd.Refused(sent.words)
                Rotated.Wiped -> return@notMemberLetsGo FolderEnd.Wiped
                Rotated.Waiting -> return@notMemberLetsGo FolderEnd.Refused(earlierWaiting(summary.name))
                is Rotated.Sent -> if (sent.end != CallEnd.Stale) return@notMemberLetsGo folderEnd(sent.end, summary.name) ?: FolderEnd.Landed
            }
        }
        FolderEnd.Refused("${summary.name} keeps changing. Try again in a moment.")
    }
}

/*
 * New family folder (route 21, the web's createFamilyFolder): a member list change of its own listing the folder's key, the key
 * granted to everyone in the family, and the folder's top folder named and sealed on this phone, kept and sent. An earlier
 * change kept unanswered is said first, never sent in its place; another manager's change (`stale`) is built over.
 */
fun FamilySync.createFolder(summary: GroupSummary, name: String): FolderEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { FolderEnd.Wiped }) {
        repeat(3) {
            val staged = stageCall(summary) { _, revision, kems ->
                ledger.areaCreateBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, name,
                    vault.accountKeyVersion(), kems)
            }
            val sent = when (staged) {
                // Staged means its entry is on disk: whatever goes wrong after (the server may even have taken it), the same
                // call is settled at the next open, never a second folder made over it. A lost session, a family this
                // account is no longer in and a cancelled turn go on as they would anywhere.
                is Staged.Call -> try {
                    sendKept(summary, staged.kept)
                } catch (failed: Exception) {
                    if (failed is NotAuthenticated || failed is kotlinx.coroutines.CancellationException ||
                        (failed is GroupsApiError && failed.isNotMember)) throw failed
                    return@notMemberLetsGo FolderEnd.Pending(GroupsApiError.NO_ANSWER)
                }
                is Staged.Refused -> return@notMemberLetsGo FolderEnd.Refused(staged.words)
                Staged.Wiped -> return@notMemberLetsGo FolderEnd.Wiped
                Staged.Unchanged -> return@notMemberLetsGo FolderEnd.Refused(UNCHANGED)
                Staged.Waiting -> return@notMemberLetsGo FolderEnd.Refused(earlierWaiting(summary.name))
            }
            if (sent != CallEnd.Stale) return@notMemberLetsGo folderEnd(sent, summary.name) ?: FolderEnd.Landed
        }
        FolderEnd.Refused("${summary.name} keeps changing. Try again in a moment.")
    }
}

/* A sent call's end as a folder change says it; null for landed. */
private fun folderEnd(end: CallEnd, family: String): FolderEnd? = when (end) {
    CallEnd.Landed -> null
    is CallEnd.Pending -> FolderEnd.Pending(end.reason)
    is CallEnd.Refused -> FolderEnd.Refused(end.words, FilesWaiting.of(end.code, end.data, end.said))
    CallEnd.Wiped -> FolderEnd.Wiped
    CallEnd.Stale -> FolderEnd.Refused("$family changed while you were working on it. Try again.")
    CallEnd.OtherKeys, CallEnd.Other, CallEnd.Withheld -> FolderEnd.Refused("Nothing was changed.")
}

/*
 * A folder's key replacement (route 24; the web's replaceKeys): a new key for the folder on the member list, its top folder
 * re-keyed and its documents sealed again in the same call, then walked in the background like a removal's. What route 3's
 * `due.rotations` asks of a manager (a share or link stopped in the folder).
 */
internal fun FamilySync.replaceKeys(summary: GroupSummary, workspaceId: String): Rotated = rotatingCall(summary, { null }) { _, revision, identities ->
    ledger.areaRotationBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, gather(summary.id, workspaceId, folderKinds(null, workspaceId)),
        vault.accountKeyVersion(), identities.kems())
}

/*
 * A family folder whose previous top-folder key doesn't open with its current key while its walk runs: one this phone held
 * itself is put again (route 28; the web's repairPreviousRoots), so a member given only the new key reads what the walk
 * hasn't reached. The core decides from route 25's root, and never from a key a served envelope gave. One folder's failure
 * keeps neither the others nor what the pass did before from being told; the next check tries again.
 */
internal fun FamilySync.repairPreviousRoots(summary: GroupSummary, view: FamilyView): Int {
    var repaired = 0
    for (area in view.areas) {
        val rotation = area.rotation?.takeIf { it.id != null } ?: continue
        val root = area.root ?: continue
        val raw = runCatching { JSONObject(root.rawJson) }.getOrNull() ?: continue
        val previous = raw.optString("prevKeyEnvelope").ifEmpty { null } ?: continue
        fun epoch(key: String) = if (raw.isNull(key) || !raw.has(key)) null else raw.optLong(key, -1L).takeIf { it >= 0 }?.toULong()
        val checked = ledger.previousRootRepair(summary.id, area.workspaceId, PreviousRoot(root.id, root.parentKeyEpoch,
            runCatching { base64urlDecode(previous) }.getOrNull(), epoch("prevKeyEpoch"), epoch("prevParentKeyEpoch")))
        if (checked !is PreviousRootRepair.Repair) continue
        try {
            api.putPreviousRoot(summary.id, area.workspaceId, rotation.id!!, base64urlEncode(checked.previousRootKeyEnvelope))
            repaired++
        } catch (failed: Exception) {
            if (failed is NotAuthenticated || failed is kotlinx.coroutines.CancellationException || (failed is GroupsApiError && failed.isNotMember)) throw failed
            runCatching { android.util.Log.w("HushOSFamilies", "a folder’s previous key wasn’t put again: ${failed.javaClass.simpleName}") }
        }
    }
    return repaired
}

/*
 * What a manager's due work did, for the page: the departed marked left, folders given new keys, keys repaired, what to say,
 * whether it waited (`deferred`) for changes kept unanswered on this phone, whether members' new keys were taken in, whether
 * a removal kept here went on and ended (`removed`), whether the family's key became a larger one, and whether something was
 * refused with nothing to say (`refused`), so that it rests like any refusal.
 */
data class DueDone(val markedLeft: Boolean = false, val rotated: Int = 0, val repaired: Int = 0, val said: List<String> = emptyList(), val deferred: Boolean = false,
    val tookKeys: Boolean = false, val removed: Boolean = false, val largerKey: Boolean = false, val refused: Boolean = false)

/*
 * What route 3 says is due, done by a manager's device at each open of the family (the web's runDue): grants owed filled,
 * then the manager half: the departed marked left, members' new keys taken into the member list, folders owed new keys given
 * them, a previous top-folder key repaired, and
 * the folders' lists of shares seen (seeFamilyShares). Each step reads route
 * 3 again, since the one before may have cleared it. A refusal is said; what was kept unanswered goes at the next open.
 *
 * A removal confirmed on this phone comes before the keys of whoever it is about: with new ones waiting, it goes on first
 * (`continued` hears how it ended), and as long as it waits, nothing here takes them in. A folder's own key change waits for
 * members' new keys: it goes to the keys the member list names.
 */
fun FamilySync.runDue(summary: GroupSummary, names: (String) -> String? = { null },
    continued: (FamilyOutbox.Removal, RemovalEnd) -> Unit = { _, _ -> }): DueDone = exclusive(summary.id) {
    val pass = DuePass()
    notMemberLetsGo(summary.id, { DueDone() }) {
        try {
            dueSteps(summary, names, pass) { removal, end ->
                if (end !is RemovalEnd.Pending && end != RemovalEnd.Wiped) pass.removed = true
                continued(removal, end)
            }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            // What was done before it shows all the same; the rest goes on at the next open.
            if (!pass.changed || error is NotAuthenticated || (error is GroupsApiError && error.isNotMember)) throw error
            if (!FamilySync.unanswered(error)) pass.said += FamilyWords.error(error)
            pass.done()
        }
    }
}

/* What a due pass did so far: known also where a later step throws. */
private class DuePass {
    var marked = false
    var tookKeys = false
    var rotated = 0
    var removed = false
    var largerKey = false
    var refused = false
    val said = ArrayList<String>()
    val changed: Boolean get() = marked || tookKeys || rotated > 0 || removed || largerKey

    fun done(repaired: Int = 0, deferred: Boolean = false) = DueDone(marked, rotated, repaired, said, deferred, tookKeys, removed, largerKey, refused)
}

private fun FamilySync.dueSteps(summary: GroupSummary, names: (String) -> String?, pass: DuePass, continued: (FamilyOutbox.Removal, RemovalEnd) -> Unit): DueDone {
    // Nothing is staged over a change kept unresolved (the staging gate): due work then waits for the next open.
    var due = api.group(summary.id).due ?: return DueDone()
    // Grants any member can fill first, as the web's runDue does: a call owing more than fit left the rest here.
    if (due.grants.isNotEmpty()) {
        if (fillDueGrants(summary, due.grants)) return DueDone()
        due = api.group(summary.id).due ?: return pass.done()
    }
    // The rest is a manager's, who is told who left and whose keys are other ones.
    if (!due.whole) return pass.done()
    if (due.foldIn.any { it in removing(summary.id) } && outbox.list(userId, summary.id).isEmpty()) {
        var wiped = false
        continueRemovals(summary, names) { removal, end ->
            if (end == RemovalEnd.Wiped) wiped = true
            continued(removal, end)
        }
        if (wiped) return DueDone()
        due = api.managersDue(summary.id)
    }
    if (due.markLeft.isNotEmpty()) {
        val leaving = try {
            takeNewKeys(summary, null, due.markLeft, names)
        } catch (_: RemovalFirst) {
            return pass.done(deferred = true)
        }
        when (val sent = leaving.sent) {
            is Rotated.Sent -> when (val end = sent.end) {
                CallEnd.Landed -> pass.marked = true
                is CallEnd.Refused -> pass.said += end.words
                CallEnd.Wiped -> return DueDone()
                else -> {}
            }
            // Waits for somebody's Continue, which the page offers.
            is Rotated.Refused -> if (!leaving.unlinked) pass.said += sent.words
            Rotated.Wiped -> return DueDone()
            Rotated.Waiting -> return pass.done(deferred = true)
        }
        // Until then the server takes no other member list.
        if (leaving.unlinked) return pass.done()
        due = api.managersDue(summary.id)
    }
    // One that didn't land stops the rest.
    val calls = newKeysCalls(summary.id, due)
    // Nothing to make a call of, and somebody's keys not looked at: whether Continue is for them is found here.
    if (calls.isEmpty() && newKeysDue(summary.id, due).isNotEmpty() && !lookForUnlinked(summary)) return pass.done()
    for (call in calls) {
        val taken = takeNewKeys(summary, call.people, names = names, owed = call.owed)
        // With somebody owed a folder's key, it stopped this account's own as well, which sign the next.
        if (taken.unlinked && call.owed.isNotEmpty()) break
        if (taken.unlinked) continue
        when (val sent = taken.sent) {
            is Rotated.Sent -> when (val end = sent.end) {
                CallEnd.Landed -> pass.tookKeys = true
                is CallEnd.Refused -> pass.said += end.words
                CallEnd.Wiped -> return DueDone()
                else -> {}
            }
            // Everyone's keys are the listed ones by now: another manager's device took them.
            is Rotated.Refused -> if (sent.words == UNCHANGED) continue else pass.said += sent.words
            Rotated.Wiped -> return DueDone()
            Rotated.Waiting -> return pass.done(deferred = true)
        }
        if ((taken.sent as? Rotated.Sent)?.end != CallEnd.Landed) break
    }
    if (pass.tookKeys || due.foldIn.isNotEmpty()) due = api.managersDue(summary.id)
    for (workspaceId in due.keyChanges) {
        when (val sent = replaceKeys(summary, workspaceId)) {
            is Rotated.Sent -> when (val end = sent.end) {
                CallEnd.Landed -> pass.rotated++
                is CallEnd.Refused -> pass.said += end.words
                CallEnd.Wiped -> return DueDone()
                else -> {}
            }
            is Rotated.Refused -> pass.said += sent.words
            Rotated.Wiped -> return DueDone()
            Rotated.Waiting -> {
                (syncRevised(summary).state as? FamilyState.Accepted)?.view?.let { seeFamilyShares(summary.id, it) }
                return pass.done(deferred = true)
            }
        }
    }
    val view = (syncRevised(summary).state as? FamilyState.Accepted)?.view
    val repaired = view?.let { repairPreviousRoots(summary, it) } ?: 0
    // The folders' lists of shares as they are now (nothing is kept while someone who left couldn't be marked left).
    view?.let { seeFamilyShares(summary.id, it) }
    // Last: a key change or a list still owed goes first, and whoever waits for Continue holds it.
    if (view != null && largerKeyDue(view) && api.managersDue(summary.id).let { it.markLeft.isEmpty() && it.foldIn.isEmpty() && it.keyChanges.isEmpty() })
        when (takeLargerKey(summary)) {
            LargerKey.LANDED -> pass.largerKey = true
            // Nobody asked for it, so nothing is said: it only rests like any refusal, never a new key at every check.
            LargerKey.REFUSED -> pass.refused = true
            LargerKey.WAITS -> {}
        }
    return pass.done(repaired)
}

/*
 * The family key's own change to the larger size (route 10, the web's takeLargerKey), once this account is on the member list
 * with version 3 keys, which the core judges from the list. Managers still on version 2 get it under the keys they have. No
 * member list is written and no folder gets a new key. Nothing is kept of the call either: where it landed, this account's
 * own seal came with it, whether or not the answer did, and where another manager's came first (`stale`, or a seal of a later
 * key than this list's), the next sync takes theirs and none is due any more.
 */
internal fun FamilySync.takeLargerKey(summary: GroupSummary): LargerKey {
    val groupId = summary.id
    val view = (syncRevised(summary).state as? FamilyState.Accepted)?.view ?: return LargerKey.WAITS
    if (!largerKeyDue(view) || outbox.list(userId, groupId).isNotEmpty()) return LargerKey.WAITS
    val identities = fetchIdentities(groupId)
    val head = api.group(groupId)
    val revision = head.revision ?: return LargerKey.WAITS
    if (head.headVersion != view.rosterVersion.toLong() || head.headKeyVersion != view.groupKeyVersion.toLong()) return LargerKey.WAITS
    // Nobody asked for this change: a key that can't be opened here yet leaves it for later, and says nothing.
    val made = try {
        if (!openGroupKey(groupId, identities)) {
            syncRevised(summary)
            return LargerKey.WAITS
        }
        // The settings as they are now, as before every call: the sync's may be the copy of a moment ago.
        vault.familyPin(groupId)
        ledger.largerKeyBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), groupId, revision.toULong(), identities.kems())
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated || error is SessionEnded || (error is GroupsApiError && error.isNotMember)) throw error
        null
    } ?: return LargerKey.WAITS
    val answer = api.postSuccession(groupId, made)
    if (answer.status == 404 && answer.code == "not-member") {
        removedNow(groupId)
        return LargerKey.WAITS
    }
    syncRevised(summary)
    return when (answer.status) {
        in 200..299 -> LargerKey.LANDED
        0 -> LargerKey.WAITS
        else -> LargerKey.REFUSED
    }
}

internal enum class LargerKey { LANDED, REFUSED, WAITS }

/*
 * Whether this account manages the family with version 3 keys on the member list and the family's own key isn't one: then it
 * changes. Not while a folder's key change is running.
 */
fun FamilySync.largerKeyDue(view: FamilyView): Boolean =
    view.areas.none { it.rotating } && ledger.largerKeyWaits(vault.ownIdentities(), view.groupId)

/*
 * The members whose new keys this phone can take in by itself: route 3's `due.foldIn`, less whoever a removal kept here is
 * about, and those it found no signed link for. Those wait for a manager's Continue (letBackIn), and are forgotten here once
 * the server no longer names them, or the member list has another entry for them.
 */
fun FamilySync.newKeysDue(groupId: String, due: GroupDetail.Due): List<String> {
    val listed = acceptedChain(groupId)?.roster()?.members.orEmpty().associate { it.userId.lowercase() to FamilySync.commitment(it) }
    val unlinked = unlinkedKeys.computeIfPresent(groupId) { _, held ->
        held.filter { (id, entry) -> id in due.foldIn && listed[id] == entry }.takeIf { it.isNotEmpty() }
    }.orEmpty()
    val removing = removing(groupId)
    return due.foldIn.filter { it !in unlinked && it !in removing }
}
