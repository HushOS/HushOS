package com.hushos.app.data.families

import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.drive.readInParts
import com.hushos.app.data.drive.whole
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.FamilyRootsSignal
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.busy
import com.hushos.app.data.drive.noAnswer
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.editor.removeDrafts
import com.hushos.app.data.platform.FamilyMarks
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.GuardUnreadable
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.trust.GuardWords
import com.hushos.app.data.trust.Trust
import com.hushos.app.data.vault.ReplacedGround
import com.hushos.app.data.vault.toRead
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.accountKeyVersion
import com.hushos.app.data.vault.endFamilyEdits
import com.hushos.app.data.vault.familyGuardKept
import com.hushos.app.data.vault.familyGuardLeft
import com.hushos.app.data.vault.familyGuardsForgotten
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.familyPin
import com.hushos.app.data.vault.familyUserId
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.heldFamilyGuard
import com.hushos.app.data.vault.holdAsFamilyWorkspaces
import com.hushos.app.data.vault.identityEnvelope
import com.hushos.app.data.vault.keepFamilyGuard
import com.hushos.app.data.vault.letGoOfKept
import com.hushos.app.data.vault.noteFamilyWorkspaces
import com.hushos.app.data.vault.openListed
import com.hushos.app.data.vault.outsideWrite
import com.hushos.app.data.vault.oweFamilyGuard
import com.hushos.app.data.vault.ownIdentities
import com.hushos.app.data.vault.prepareLedger
import com.hushos.app.data.vault.saveGroupPin
import com.hushos.app.data.vault.sweepFamilyCopies
import com.hushos.app.data.vault.trustAndPins
import com.hushos.app.data.vault.refusalsKept
import com.hushos.app.data.vault.rowsGone
import kotlinx.coroutines.asContextElement
import com.hushos.core.AcceptedRosters
import com.hushos.core.AreaBlock
import com.hushos.core.CoreException
import com.hushos.core.FamilyChecked
import com.hushos.core.ForkOf
import com.hushos.core.GroupIntegrity
import com.hushos.core.GroupPin
import com.hushos.core.GroupRole
import com.hushos.core.GroupVerdict
import com.hushos.core.GroupWriter
import com.hushos.core.Integrity
import com.hushos.core.IdKind
import com.hushos.core.MarkSide
import com.hushos.core.MarkSource
import com.hushos.core.MemberStatus
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.OpenedArea
import com.hushos.core.PinKeys
import com.hushos.core.PinMerge
import com.hushos.core.RecordReader
import com.hushos.core.RecordStatement
import com.hushos.core.RecordVerdict
import com.hushos.core.RosterMember
import com.hushos.core.ServedAcceptance
import com.hushos.core.ServedArea
import com.hushos.core.ServedAreaGrant
import com.hushos.core.ServedChain
import com.hushos.core.ServedOrigin
import com.hushos.core.ServedRecord
import com.hushos.core.ServedRekey
import com.hushos.core.SignedGroupStatement
import com.hushos.core.SignerHistory
import com.hushos.core.TrustedKeys
import com.hushos.core.VersionStatement
import com.hushos.core.WriterPin
import com.hushos.core.areaWriteVersion
import com.hushos.core.base64urlDecode
import com.hushos.core.checkId
import com.hushos.core.digestHex
import com.hushos.core.keyCommitment
import com.hushos.core.mergePin
import com.hushos.core.pinAhead
import com.hushos.core.servedRaceMessage
import org.json.JSONObject
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantLock

/*
 * Syncing one family on this phone (docs/groups-mobile-plan.md, Android 1; iOS's FamilySync.swift, the web's
 * lib/groups/sync.ts and pins.ts): the member list from route 5, accepted by the core's area ledger against this person's
 * marks (the device record, the settings pin, the family guard and the chain committed this session); the guard the
 * acceptance hands back stored first, then the record, never over one at a later roster version; every family folder
 * from route 25 opened from its grant and its top folder listed through the ledger; and only then the settings pin
 * brought up to the acceptance with the folders just opened. Every rule is the core's; this file fetches, stores and
 * keeps the order, one family at a time (a second sync of the same family waits for the first).
 */

/* Whether a family folder could be written on this device, as the web words it (sync.ts areaWrite). */
enum class AreaWrite { WRITABLE, READ_ONLY, KEYS_CHANGED }

/* One family folder, as this device opened it. */
data class FamilyArea(
    val workspaceId: String,
    /* From the top folder's sealed metadata; null when it did not open. */
    val name: String? = null, val root: NodeView? = null,
    /* The folder's key opened from a grant the member list vouches for. */
    val opened: Boolean = false,
    /* Its top folder opened through the ledger at the member list's latest key version. */
    val rootListed: Boolean = false,
    /* The key change route 25 says is running in it (a removal's, a departure's), if any. */
    val rotation: SpaceRotation? = null, val write: AreaWrite = AreaWrite.READ_ONLY,
    /* The folder's place in its change feed at this check: the server moves it for every item given new keys. */
    val changeSeq: Long? = null,
) {
    val openable: Boolean get() = opened && root != null && name != null
    val rotating: Boolean get() = rotation != null

    /* What its row says under its name, in the web's words (s/$groupId/index.tsx, areaLine): only something out of the ordinary. */
    val line: String? get() = when {
        !openable -> "Couldn’t check this folder’s keys"
        write == AreaWrite.READ_ONLY -> "Open only: its keys couldn’t be checked here"
        write == AreaWrite.KEYS_CHANGED -> "Its keys changed. Open it to check again."
        rotating -> "Finishing a key change…"
        else -> null
    }
}

/* A member as the accepted member list names them: roles are the list's, names come from route 3. */
/* `since`: the member list version their entry last changed at (keys, roles or status): which membership a row shows. */
data class FamilyMember(val userId: String, val roles: List<String>, val commitment: String?, val since: ULong)

/* Folders this family's member list names that aren't its own (the ledger's foreign_listings), one notice per owner. */
data class ForeignNotice(val owner: String?, val count: Int) {
    fun title(family: String) = when {
        owner == null -> "$family’s member list names your own files"
        count == 1 -> "$family’s member list names a folder that isn’t its own"
        else -> "$family’s member list names folders that aren’t its own"
    }

    fun body(family: String, familyOf: (String) -> String?): String {
        val them = if (count == 1 && owner != null) "it" else "them"
        val what = owner?.let { "${if (count == 1) "one" else count.toString()} of ${familyOf(it) ?: "another family"}’s folders" } ?: "your own files, in My files"
        return listOf("It names $what.", "HushOS ignored that, so nothing in $them changed.",
            "Someone who manages, or managed, $family signed it. Tell its other members.").joinToString(" ")
    }
}

data class FamilyView(
    val groupId: String, val rosterVersion: ULong, val rosterDigest: String, val groupKeyVersion: ULong,
    val members: List<FamilyMember>, val areas: List<FamilyArea>,
    /* This device's saved check didn't open and the family was checked from the start. */
    val recordReset: Boolean,
    /* A roster named keys that aren't this account's for its entry. */
    val ownEntryWrong: Boolean,
    /* The member list still names this account's previous keys: a note, not a warning. */
    val ownEntryBehind: Boolean,
    val foreign: List<ForeignNotice>,
    /*
     * The family's sharing setting as its member list sets it (docs/family-sharing-design.md 1), whether the list carries a
     * policy this app doesn't know (then nothing is changed here), and whether this account may share from its folders now.
     */
    val sharing: com.hushos.core.SharingPolicy = com.hushos.core.SharingPolicy.OFF,
    val unknownPolicies: Boolean = false,
    val mayShare: Boolean = false,
    /* Who may take the family over once nobody manages it, as the member list signs it. */
    val standIn: String? = null,
) {
    /*
     * What the managers' list of shares and links was read against; another value means it is read again. A share or link goes
     * as its item gets new keys, which moves the folder's `changeSeq`, or with the member list. The end of a key change takes
     * none away and moves nothing.
     */
    val sharesAsOf: Set<String> get() = areas.mapTo(hashSetOf(groupId, rosterDigest)) { "${it.workspaceId}:${it.changeSeq}" }
}

/* The hard warning's technical details: what was shown differently, at which version, and where each side came from. */
data class FamilyFork(val memberList: Boolean, val version: ULong, val sides: List<Side>) {
    data class Side(val digest: String, val from: List<String>)
}

sealed interface FamilyState {
    /* Accepted the invitation, not let in yet. */
    data object Waiting : FamilyState
    /* Nothing on this device or in the account's settings checked the family: only joining can start it. */
    data object Unchecked : FamilyState
    data class Accepted(val view: FamilyView) : FamilyState
    /* The member list was shown differently to this person: nothing opens. */
    data class Fork(val fork: FamilyFork) : FamilyState
    /* The server said this account is not in the family: what the phone kept of it is gone. */
    data object Wiped : FamilyState
    /*
     * Couldn't check, in FamilyWords' words, which never decide anything. `transient`: there was no answer (`FamilySync.transient`),
     * so nothing is known that wasn't, and what is open stays. `removal`: the server said this account is not in the family, but
     * this phone couldn't let go of it yet (its guard not stored or read); the family is refused meanwhile. `outdated`: the server
     * no longer serves this version of the app. `again`: what waits for the check asks again later (`FamilySync.mayPass`).
     */
    data class Failed(val words: String, val transient: Boolean = false, val removal: Boolean = false, val outdated: Boolean = false, val again: Boolean = transient) : FamilyState {
        companion object {
            fun of(error: Throwable) = Failed(FamilyWords.error(error), transient = FamilySync.transient(error), outdated = com.hushos.app.data.platform.Problems.refusedAsOld(error), again = FamilySync.mayPass(error))
        }
    }

    /* Whether nothing of the family is open on this phone by it: everything but accepted, and no answer. */
    val letsGo: Boolean get() = when (this) {
        is Accepted -> false
        is Failed -> !transient
        else -> true
    }

    /* Whether a family closed as this stays so after a later look found `state`: no answer opens nothing, and covers no reason. */
    fun staysClosed(state: FamilyState): Boolean = letsGo && state is Failed && state.transient
}

/*
 * What the screens make of a families' list that didn't come. Refused, by HushOS or with an answer this app can't place, it
 * closes every family open here, as its own check would, with why; nothing of a family goes from this phone for it, and none
 * is let go of. The next list that comes has each checked, which opens it again. No answer changes nothing.
 */
class FamilyListFailure(error: Throwable, served: Boolean?, states: Map<String, FamilyState>) {
    /* The list was answered with a no: only one that comes opens a family again, never a check of that family alone. */
    val refused: Boolean = !FamilySync.transient(error)

    /*
     * The server has no families, which it says so itself (501). One from before them has no such route, and its bare 404 counts
     * only where no family was heard of: in front of a server that has them it is somebody else's.
     */
    val unserved: Boolean = error is GroupsApiError && (error.status == 404 || error.status == 501) && (refused || served != true && states.isEmpty())

    /* The families that close, and as what. */
    val closed: Map<String, FamilyState.Failed> =
        if (refused) states.filterValues { !it.letsGo }.mapValues { FamilyState.Failed.of(error) } else emptyMap()

    companion object {
        /* Whether the list is asked for by itself again: always, but of a server that has no families, and had none open here. */
        fun asksAgain(served: Boolean?, states: Map<String, FamilyState>): Boolean = served != false || states.isNotEmpty()
    }
}

class FamilySync(
    internal val vault: Vault,
    internal val api: GroupsApi = GroupsApi(vault.api.session, vault.api.calls),
    records: FamilyRecords = FamilyRecords.of(vault.context),
    internal val now: () -> Instant = { Instant.now() },
    /*
     * Whether this sync sweeps family copies (the allowlist sweep): the app's does; a transfer job's (Vault.jobFamilies)
     * never does, since its keep list holds only the family it opened and would delete the app's copies of the rest.
     */
    private val sweeps: Boolean = true,
    /*
     * Whether a family this sync accepts for the first time, or lets go of, is told to the Files app (FamilyRootsSignal):
     * every sync's but the Files app provider's own, whose own loads decide its roots.
     */
    private val tellsFiles: Boolean = true,
) : HereFamilies {
    // Bound to this vault's session: once it is closed, nothing it does writes or deletes a record.
    internal val records: FamilyRecords = records.whileOpen { !vault.closed }
    private val turns = ConcurrentHashMap<String, ReentrantLock>()
    /* Key changes waiting for a folder's list of shares, each left alone for two minutes (FamilyWalks.kt). */
    internal val listWaits = ListWaits()
    /* By run: the folder's change number when only a newer version of the app could finish it (leftForUpdate). */
    internal val outdatedWalks = java.util.concurrent.ConcurrentHashMap<String, Long>()
    /* Families accepted in this process (and not refused, forked or wiped since): whose proven folders' copies may stay. */
    private val accepted: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val details = ConcurrentHashMap<String, GroupDetail>()
    private val identities = ConcurrentHashMap<String, Map<String, MemberIdentity>>()
    private val names = ConcurrentHashMap<String, String>()
    private val areasOf = ConcurrentHashMap<String, List<String>>()
    /* Every family folder this process learned of, to its family: never forgotten in a session. */
    private val groupsOf = ConcurrentHashMap<String, String>()
    /* Whether this person vouched for each family (Settings.familyChecked), read after every accepted sync. */
    internal val vouched = ConcurrentHashMap<String, Boolean>()
    /* Each family's chain as this process last committed it: the pair code is worked out over it. */
    private val chains = ConcurrentHashMap<String, AcceptedRosters>()
    /* Families whose last refusal was a fork (lowercase): a later refusal keeps the core's fork. A commit clears it. */
    private val forked: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /* Families route 2 stopped listing that this session wiped on the server's not-member: not asked about again unless listed again. */
    private val settledUnlisted: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /*
     * Members whose new keys no signed link leads to, by family: not tried at every check (newKeysDue). Each with the entry
     * the member list had for them then (its key commitment), since another entry is another question.
     */
    internal val unlinkedKeys = ConcurrentHashMap<String, Map<String, String?>>()
    /* How many folder keys one call may bring; a test needs fewer. */
    internal var grantsPerCall = MAX_GRANTS_PER_CALL
    /* How a kept call waits before it is sent again, in milliseconds, so that a server in trouble isn't asked without end; a test's may take no time. */
    internal var resendPause: (Long) -> Unit = { Thread.sleep(it) }
    /* The versions of each family's list that name none of this account's keys, judged with those the server has now (accept). */
    private val wrongAsServed = ConcurrentHashMap<String, List<ULong>>()

    internal val ledger get() = vault.areaLedger
    override val userId: String get() = vault.familyUserId

    /* Chain calls this sync saw land: each makes a pass's folder listing from before it stale. */
    @Volatile private var landings = 0L
    internal fun chainLanded() { landings++ }

    /* Route 25, as the pass this sync runs in has it (asked at most once in it, and again after a call lands), else asked now. */
    /* Every folder of a family's, as the server lists them now: one may not be open on this phone. */
    fun folderWorkspaces(groupId: String): Set<String> = api.spaces()[groupId.lowercase()].orEmpty().mapTo(HashSet()) { it.workspaceId.lowercase() }

    /* The folders that stay when this account goes: of every family somebody else is in too. None on a server without families. */
    fun sharedFolderWorkspaces(): Set<String> {
        val spaces = try { api.spaces() } catch (error: GroupsApiError) { if (error.status == 501) return emptySet() else throw error }
        return spaces.filterKeys { groupId -> api.group(groupId).members.count { it.state == "active" } > 1 }.values.flatten().mapTo(HashSet()) { it.workspaceId.lowercase() }
    }

    private fun spaces(): Map<String, List<SpaceArea>> {
        val current = passSpaces.get() ?: return api.spaces()
        val at = landings
        current.spaces?.let { if (current.landingsAt == at) return it }
        return api.spaces().also {
            current.spaces = it
            current.landingsAt = at
        }
    }


    /* What kept calls the staging gate sent first came to, for whoever draws the family next to say: kept on disk until read. */
    fun keptEnds(groupId: String): List<KeptEnd> = outbox.ends(userId, groupId)

    /* One kept end read (its notice closed): gone for good. */
    fun dropKeptEnd(groupId: String, outboxId: String) = outbox.dropEnd(userId, groupId, outboxId)

    /* The documents-cleared words kept for the family since they were last taken, each once (kept on disk until taken). */
    fun takeCleared(groupId: String): List<String> = outbox.takeUnsaid(userId, groupId)

    /*
     * The family folders the chain this process last committed lists as live (every listed area less its tombstones): what
     * a removal or marking someone left must rotate, as the worker reads them. None before a commit.
     */
    internal fun liveAreas(groupId: String): List<String>? =
        chains[groupId]?.let { chain -> (chain.areaKeys().keys - chain.retiredAreas().toSet()).map { it.lowercase() }.sorted() }

    /* Route 2: the families whose ids are ids (a server's other strings never reach a path or a file name). */
    fun list(): List<GroupSummary> {
        val lists = vault.familyState.lists
        val ask = lists.asks(android.os.SystemClock.elapsedRealtime())
        val answer = try { Result.success(api.listGroups().filter { FamilyRecords.valid(it.id) }) } catch (error: Throwable) { Result.failure(error) }
        val error = answer.exceptionOrNull()
        // The session's end, or the asker's, is no matter of which list is newer.
        val over = error is com.hushos.app.data.drive.NotAuthenticated || error is com.hushos.app.data.vault.SessionEnded || error is kotlinx.coroutines.CancellationException
        val said = if (over) answer else lists.ended(ask, answer.takeUnless { error != null && transient(error) }) { groups -> groups.forEach { names[it.id] = it.name } } ?: answer
        // Ended in no list, whoever's refusal that is: no family was checked, and what is kept from them waits for a check that ends accepted.
        return said.onFailure { vault.familyState.noneChecked() }.getOrThrow()
    }

    /* The refusal of the families' list that stands for the session, if one does: nothing read before it opens a family after it. */
    val listRefusal: Throwable? get() = vault.familyState.lists.refused

    /*
     * Route 2, and every family this phone holds (a device record, or a chain accepted this session) that it no longer
     * lists asked about once (route 5 from the record's version): only the server's 404 `not-member` wipes one. A family
     * still served (route 2 caught between two states) or no answer changes nothing; a list that didn't load throws here
     * and nothing is unlisted. The wiped families come back beside the list, and so does one whose wipe couldn't finish
     * (its guard not stored or read): refused, nothing of it open, its words said, and asked again on the next list.
     */
    fun listReconciling(): Pair<List<GroupSummary>, List<Revised>> {
        val listed = list()
        settledUnlisted.removeAll(listed.map { it.id.lowercase() }.toSet())
        // Each removal with the revision it took inside the family's turn: an answer from before it never shows after it.
        val wiped = unlisted(listed).sorted().mapNotNull { id ->
            exclusive(id) { askUnlisted(id)?.let { Revised(it, revise(), id) } }
        }
        // Kept for whoever draws the families (FamiliesModel), whichever caller found them: the background work using
        // the app's vault finds a removal as surely as the app does, and the screens must let go of it too.
        publishRemovals(wiped)
        return listed to wiped
    }

    /*
     * Route 5 asked about `groupId` directly (a queued upload's family route 2 doesn't list): true only on the server's
     * not-member, false while it still serves the family; any other answer, a dropped route included, is thrown.
     */
    fun notMember(groupId: String): Boolean = try {
        api.rosters(groupId, 0)
        false
    } catch (error: GroupsApiError) {
        if (error.isNotMember) true else throw error
    }

    /*
     * Every wipe of a family, whoever ran it (a sync's not-member, route 2's reconciliation, a member check, a join, a
     * leave), queued for the screens and told: the background work shares the app's vault and must not leave them drawing
     * what it let go of. A wipe that couldn't finish goes too, as the refusal it leaves.
     */
    internal fun publishRemovals(found: List<Revised>) {
        if (found.isEmpty()) return
        removals.addAll(found)
        // The Files app's family roots are checked again: one of them may have gone.
        if (tellsFiles) FamilyRootsSignal.moved(vault.context)
        onRemovals?.invoke()
    }

    /* Removals and unfinished wipes found by any caller of listReconciling, until the screens take them. */
    private val removals = java.util.concurrent.ConcurrentLinkedQueue<Revised>()
    /* Told when a caller found some (the background work, say); the screens then take them. */
    @Volatile var onRemovals: (() -> Unit)? = null

    /* The removals found since the last call, each once, in the order found. */
    fun takeRemovals(): List<Revised> = generateSequence { removals.poll() }.toList()

    /*
     * Families this phone still holds something of (StillHere) that `listed` doesn't name: a removal not settled yet (the
     * server's not-member never came, or the wipe couldn't finish). Only a confirmed not-member lets go of one, so until
     * this is empty the background check stays scheduled.
     */
    fun unsettled(listed: List<GroupSummary>): List<String> {
        return (StillHere.families(vault.context, userId, records) - listed.map { it.id.lowercase() }.toSet()).toList()
    }

    /*
     * The families this phone knows that `listed` doesn't name, but for those the server said this account isn't in. Any left
     * once they were asked about (listReconciling) may still hold what is looked for.
     */
    fun unlisted(listed: List<GroupSummary>): Set<String> =
        // Every family something may still be here of, its record gone or not: nothing of it outlives the family.
        (StillHere.families(vault.context, userId, records) + groupsOf.values.map { it.lowercase() }).filter(FamilyRecords::valid).toSet() - settledUnlisted - listed.map { it.id.lowercase() }.toSet()

    private fun askUnlisted(groupId: String): FamilyState? {
        // Whatever comes of it, it is no accepted check of the family, which the next list that names it has.
        vault.familyState.checkEnded(groupId, ok = false)
        if (vault.familyWrites.waits(groupId)) vault.familyWrites.unsure(groupId)
        return try {
            // It ended before, and may be left with a note alone: its end is finished whatever the server says now.
            finishEnd(groupId)
            api.rosters(groupId, records.read(userId, groupId)?.rosterVersion?.toInt() ?: 0)
            // Still served: a list caught mid-change, never a removal.
            null
        } catch (error: GroupsApiError) {
            if (!error.isNotMember) return null
            try {
                wipe(groupId)
            } catch (failed: Exception) {
                // As run()'s removal: the guard (and so the record) kept for the two-phase wipe, but nothing of the family
                // opens. Not settled: the next list asks again, until the wipe finishes.
                refuse(groupId)
                return FamilyState.Failed(FamilyWords.error(failed), removal = true)
            }
            // A closed vault's wipe lets go of nothing (it waits for this session's next look): not settled either.
            if (records.read(userId, groupId) != null || records.ending(userId, groupId)) return null
            names.remove(groupId)
            settledUnlisted.add(groupId.lowercase())
            FamilyState.Wiped
        } catch (error: NotAuthenticated) {
            throw error
        } catch (_: Exception) {
            // No answer, any other failure: nothing is taken away.
            null
        }
    }

    /* The family's name as route 2 last listed it (what a kept copy's record carries for the notice a removal leaves). */
    internal fun nameOf(groupId: String): String? = names.entries.firstOrNull { it.key.equals(groupId, ignoreCase = true) }?.value

    /* Route 3 as the last sync read it. */
    fun detail(groupId: String): GroupDetail? = details[groupId]

    /* Route 3 read now (it answers someone who accepted, too): who manages the family, for the wait to name. */
    fun members(groupId: String): GroupDetail = api.group(groupId).also { details[groupId] = it }

    fun openInvitation(token: String): Invitation = api.openInvitation(token)
    fun acceptInvitation(token: String): String = api.acceptInvitation(token)

    /* Every family folder this process knows of, to its family id. */
    fun familyAreas(): Map<String, String> = HashMap(groupsOf)

    private fun note(areas: List<String>, groupId: String) {
        for (area in areas) groupsOf[area.lowercase()] = groupId
        vault.noteFamilyWorkspaces(areas, groupId)
    }

    /* One family synced, after any sync of it already running. */
    fun sync(summary: GroupSummary): FamilyState = syncRevised(summary).state

    /*
     * A sync with the revision it ran at: taken inside the family's turn, so a later revision is a later look at the family
     * whenever it was asked for. What publishes a family's state orders answers by it.
     */
    fun syncRevised(summary: GroupSummary): Revised {
        names[summary.id] = summary.name
        val revised = exclusive(summary.id) { Revised(run(summary), revision.incrementAndGet(), summary.id) }
        // Anything that let go of what was open (a removal finished or not, a fork, an unchecked chain, a rollback or any
        // other refusal): the screens let go of it too, whoever ran the sync. Only an accepted family, or no answer at all
        // (which leaves things as they were), isn't published.
        if (revised.state.letsGo) publishRemovals(listOf(revised))
        lastChecks[summary.id] = revised.state
        vault.familyState.lists.looked()
        return revised
    }
    /* How the last check of each family ended here (ownKeys). */
    private val lastChecks = java.util.concurrent.ConcurrentHashMap<String, FamilyState>()

    override val newestList: NewestList.Listed? get() = vault.familyState.lists.listed

    /*
     * From the family's last check here. One this phone refuses, or was shown differently, is no doubt about the keys. The
     * check's own word (`ownEntryWrong`) can't be used: it is also said of an entry of long ago, and of one that went back to
     * an earlier identity of this account's.
     */
    override fun ownKeys(groupId: String): OwnKeys {
        val last = lastChecks[groupId]
        if (last is FamilyState.Fork || last is FamilyState.Failed && !last.transient && !last.removal && !last.outdated) return OwnKeys.HELD
        val chain = chains[groupId] ?: return OwnKeys.UNKNOWN
        val own = runCatching { vault.ownIdentities() }.getOrNull() ?: return OwnKeys.UNKNOWN
        val roster = chain.roster()
        val entries = own.identities.map { com.hushos.core.rosterOwnEntry(roster, own.userId, it) }
        return when {
            com.hushos.core.OwnEntry.OK in entries -> OwnKeys.HELD
            com.hushos.core.OwnEntry.WRONG in entries -> OwnKeys.NONE
            else -> OwnKeys.UNKNOWN
        }
    }

    /* From the menu or by itself (Here): once it is answered, no list asked for before says anything of a take-over. */
    override fun stopTakeover(groupId: String): Boolean = api.stopTakeover(groupId).also { outdateLists() }

    override fun outdateLists() = vault.familyState.lists.outdate()

    data class Revised(val state: FamilyState, val revision: Long, val groupId: String? = null)

    /* A revision taken now: called only inside the family's turn, so its order is the order the family was looked at. */
    internal fun revise(): Long = revision.incrementAndGet()
    private val revision = java.util.concurrent.atomic.AtomicLong()

    /* `body` in the family's turn: one piece of work per family at a time (the web's lock); a join step that syncs runs inside its own. */
    internal fun <T> exclusive(groupId: String, body: () -> T): T {
        val lock = turns.getOrPut(groupId.lowercase()) { ReentrantLock() }
        lock.lock()
        try { return body() } finally { lock.unlock() }
    }

    /* One sync's work, inside the family's turn: an end other than accepted (afterAcceptance says that one) is the family's latest check too. */
    internal fun run(summary: GroupSummary): FamilyState {
        var accepted = false
        vault.refusalsKept()
        try {
            return FamilyMarks.timed(FamilyMarks.CHECK, { state: FamilyState -> if (state is FamilyState.Accepted) "accepted" else "not accepted" }) { check(summary) }
                .also { accepted = it is FamilyState.Accepted }
        } finally {
            if (!accepted) vault.familyState.checkEnded(summary.id, ok = false)
        }
    }

    private fun check(summary: GroupSummary): FamilyState {
        val began = vault.familyState.lists.refusals
        // The vault's writes into family folders ask this sync for the form records are signed again with.
        vault.familyJudge = this
        val groupId = summary.id
        if (!FamilyRecords.valid(groupId)) return FamilyState.Failed("Please try again.")
        // Accepted but not let in: the join's to finish, never a sync's. A device record means the join finished (a list read before it).
        // Whether this account is still in it at all: this phone may have lost its record, or the list be an old one. Only the server's
        // not-member for the family itself is an end; no answer leaves it waiting.
        if (summary.state == "accepted" && records.read(userId, groupId) == null) {
            try {
                api.rosters(groupId, 0)
            } catch (error: NotAuthenticated) {
                throw error
            } catch (error: Exception) {
                if (error is GroupsApiError && error.isNotMember) return removed(groupId)
            }
            refuse(groupId)
            return FamilyState.Waiting
        }
        return try {
            // First of all: it needs no answer from the server, and what follows may.
            finishEnd(groupId)
            vault.prepareLedger()
            var reset = false
            repeat(2) {
                when (val accepted = accept(groupId)) {
                    Acceptance.Unchecked -> { refuse(groupId); return FamilyState.Unchecked }
                    is Acceptance.Forked -> { refuse(groupId, fork = true); return FamilyState.Fork(accepted.fork) }
                    Acceptance.RecordReset -> reset = true
                    is Acceptance.Accepted -> return afterAcceptance(groupId, accepted.chain, accepted.pin, reset, began)
                }
            }
            throw FamilyFailure("This device’s saved check of the family could not be opened.")
        } catch (error: NotAuthenticated) {
            throw error
        } catch (error: GroupsApiError) {
            if (!error.isNotMember) { forgetUnlessUnanswered(groupId, error); return FamilyState.Failed.of(error) }
            removed(groupId)
        } catch (error: Exception) {
            forgetUnlessUnanswered(groupId, error)
            FamilyState.Failed.of(error)
        }
    }

    /* The server said this account isn't in the family: everything of it goes. */
    private fun removed(groupId: String): FamilyState = try {
        wipe(groupId)
        FamilyState.Wiped
    } catch (failed: Exception) {
        // The guard the wipe hands back couldn't be stored (or read): nothing of the family was let go of, but nothing of it opens either.
        refuse(groupId)
        FamilyState.Failed(FamilyWords.error(failed), removal = true)
    }

    /*
     * Whether an open editor may save into the family (FamilyWrites). A check that met something that isn't an answer (a 408, a 429,
     * a 5xx, a page) holds that back until the next one, and so does a refused list of families. No connection doesn't.
     */
    fun saves(groupId: String): Boolean = vault.familyWrites.may(groupId)

    /* Refused (a rollback, a race that kept losing, keys that didn't check): nothing of the family stays open. No answer leaves it as it was. */
    private fun forgetUnlessUnanswered(groupId: String, error: Throwable) {
        if (!transient(error)) refuse(groupId) else if (!unanswered(error) || isPage(error)) vault.familyWrites.unsure(groupId)
    }

    /*
     * Refused (a settings rollback, a fork, a guard that can't be stored, an unchecked chain, keys that didn't check): the
     * core opens and writes nothing of the family until a chain is committed again (the web's uncommit), so no listing
     * reopens its rows through the chain an earlier sync committed, and nothing of it stays open here. A refusal of a
     * family found forked keeps the fork.
     */
    internal fun refuse(groupId: String, fork: Boolean? = null) {
        // Of a family found forked before, a refusal is only that: its end was acted on then, as a removal's is before its wipe can fail.
        val ends = fork == true
        val fork = fork ?: (groupId.lowercase() in forked)
        if (fork) forked.add(groupId.lowercase())
        vault.familyState.checkEnded(groupId, ok = false)
        accepted.remove(groupId.lowercase())
        vault.familyWrites.ended(groupId)
        ledger.uncommit(groupId, fork)
        chains.remove(groupId)
        if (ends) end(groupId)
        vault.forgetWorkspaces(knownAreas(groupId), rows = false)
        sweepCopies()
    }

    /*
     * The allowlist sweep (Vault.sweepFamilyCopies): only the copies of folders proven this process to belong to a family
     * accepted now stay. Run when this sync starts (before any family download), after every refusal, fork or wipe, and
     * whenever a family's folders change.
     */
    internal fun sweepCopies() {
        if (!sweeps) return
        val keep = groupsOf.filterValues { it.lowercase() in accepted }.keys
        vault.sweepFamilyCopies(keep)
    }

    init {
        vault.familyJudge = this
        sweepCopies()
    }

    /*
     * What follows a committed acceptance, a sync's or a join's (the web's afterAccept): every family folder opened from
     * its grant, then the settings pin brought up to the acceptance with the folders just opened. `began`: the refusals there were of
     * the families' list before anything of it was asked for.
     */
    internal fun afterAcceptance(groupId: String, chain: AcceptedRosters, pin: GroupPin, reset: Boolean, began: Int): FamilyState {
        val areas = openAreas(groupId, chain)
        return when (val settled = settle(groupId, pin, chain, areas.mapNotNull { it.second })) {
            is Settled.Forked -> { refuse(groupId, fork = true); FamilyState.Fork(settled.fork) }
            is Settled.Done -> {
                // Newly accepted in this process (a join, a relaunch's first sync): the Files app's roots are checked again.
                if (accepted.add(groupId.lowercase()) && tellsFiles) FamilyRootsSignal.moved(vault.context)
                // The member list's names: a failure keeps the acceptance, but a not-member here is a removal like any
                // other (the sync's or the join's wipe), never an accepted family with its keys and copies kept.
                try {
                    details[groupId] = api.group(groupId)
                } catch (error: GroupsApiError) {
                    if (error.isNotMember) throw error
                } catch (error: Exception) {
                    if (error is NotAuthenticated) throw error
                }
                // Read with the settings the pin was just saved into: Verified by the family only when this person vouched for it.
                vouched[groupId] = runCatching { vault.settingsToLook().first.familyChecked(groupId) }.getOrDefault(false)
                acceptedNow(groupId, began)
                FamilyState.Accepted(view(groupId, settled.latest ?: chain, areas.map { it.first }, reset))
            }
        }
    }

    /*
     * The check ended accepted: from here it is the family's latest (what the kept copies' rule asks) and the family may be written to, and only now do the
     * folders it found the family no longer has take what was kept from them. A leave noted and not on its way didn't land.
     */
    private fun acceptedNow(groupId: String, began: Int) {
        if (vault.closed) return
        vault.familyWrites.accepted(groupId, began)
        vault.familyState.checkEnded(groupId, ok = true)
        vault.familyState.listsStand(groupId)
        val user = vault.api.session.userId
        if (groupId.lowercase() !in vault.familyState.leaving) KeptRemovals.clearLeaving(vault.context, user, groupId)
        val gone = unlisted.remove(groupId).orEmpty()
        if (gone.isEmpty()) return
        // One a full disk neither notes nor lets go stays until the next check, which finds it again.
        for (ws in gone) runCatching { KeptRemovals.note(vault.context, user, vault.ledgerGeneration, groupId, ws, nameOf(groupId), tell = false) }
        vault.letGoOfKept(groupId, gone)
    }

    /* Tests: runs right before the core is asked to forget a family (a process dying there). */
    internal var beforeForget: (() -> Unit)? = null

    /* Folders the check under way found route 25 no longer lists for the family, until it ends accepted (acceptedNow). */
    private val unlisted = ConcurrentHashMap<String, List<String>>()

    /* Whether this person vouched for the family, as the last accepted sync read it. */
    fun familyChecked(groupId: String): Boolean = vouched[groupId] ?: false

    internal fun acceptedChain(groupId: String): AcceptedRosters? = chains[groupId]
    internal fun noteAccepted(groupId: String, chain: AcceptedRosters) {
        chains[groupId] = chain
        forked.remove(groupId.lowercase())
    }

    /*
     * The server said not-member outside a sync (a member check's own roster read): let go of in two phases as a sync's
     * removal is, and Wiped; a guard the wipe can't store leaves the family refused instead.
     */
    internal fun removedNow(groupId: String): Revised = exclusive(groupId) {
        val state = try {
            wipe(groupId)
            FamilyState.Wiped
        } catch (failed: Exception) {
            refuse(groupId)
            FamilyState.Failed(FamilyWords.error(failed), removal = true)
        }
        Revised(state, revision.incrementAndGet(), groupId).also { publishRemovals(listOf(it)) }
    }

    /*
     * Leaving (route 20), then this phone's wipe, as a removal's (the web's LeaveDialog then wipeGroup): the family's keys,
     * its device record, its folders' rows and keys and every copy opened from them go; the settings pin and the family
     * guard stay as marks, so the family coming back is never first use. A refusal (the organizer, the last manager, the
     * payer) or no answer keeps everything. A not-member answer is a leave that already happened: the same wipe.
     * `waiting` and `endLinks` as the route's.
     */
    fun leave(groupId: String, endsLapsed: List<String> = emptyList(), waiting: List<com.hushos.core.WaitingTold> = emptyList(), endLinks: Boolean = false): Leaving {
        if (!FamilyRecords.valid(groupId)) return Leaving.Refused("Please try again.")
        // Noted first: whichever vault hears of it before this one does lets go of what was kept without a notice (the
        // confirmation said it goes). A refusal takes the note back; no answer leaves it, until a check finds them a member.
        val leaver = vault.api.session.userId
        val leaving = vault.familyState.leaving
        if (!vault.closed) KeptRemovals.noteLeaving(vault.context, leaver, vault.ledgerGeneration, groupId)
        leaving.add(groupId.lowercase())
        val dissolved = try {
            api.leave(groupId, endsLapsed, waiting, endLinks)
        } catch (error: GroupsApiError) {
            if (!error.isNotMember && !transient(error)) KeptRemovals.clearLeaving(vault.context, leaver, groupId)
            if (error.code == "ends-lapsed" && error.plans.isNotEmpty()) return Leaving.EndsLapsed(error.plans)
            FilesWaiting.of(error)?.let { return Leaving.Waiting(it) }
            if (!error.isNotMember) return Leaving.Refused(leaveWords(error))
            false
        } catch (error: NotAuthenticated) {
            KeptRemovals.clearLeaving(vault.context, leaver, groupId)
            throw error
        } finally {
            leaving.remove(groupId.lowercase())
        }
        val removed = removedNow(groupId)
        // Not asked about again from route 2's side (it no longer lists the family) unless it lists it again.
        if (removed.state == FamilyState.Wiped) settledUnlisted.add(groupId.lowercase())
        return Leaving.Left(removed, dissolved)
    }

    sealed interface Leaving {
        /* Left: `removed` is the wipe's outcome (Wiped, or Failed when this phone couldn't let go of everything). */
        data class Left(val removed: Revised, val dissolved: Boolean) : Leaving
        data class Refused(val words: String) : Leaving
        /* Lapsed plans this person pays for end with the leave: said, and confirmed by id on the next press. */
        data class EndsLapsed(val plans: List<FamilyLapsedPlan>) : Leaving
        /* They are the last one in it, and more files wait in its folders than they were told: asked again. */
        data class Waiting(val refusal: FilesWaiting) : Leaving
    }

    /* A device record nothing opens any more: its folders' rows and keys first (the sweep takes their copies), then the record. What is unsaved in them stays, and is found by their note. */
    internal fun dropRecord(groupId: String) {
        val areas = knownAreas(groupId)
        records.noteAreas(userId, groupId, areas)
        vault.forgetWorkspaces(areas)
        if (!vault.rowsGone(areas)) throw FamilyRecords.Unsaved()
        records.delete(userId, groupId)
        sweepCopies()
    }

    /*
     * The family ended for this account: the server said so in this run, its member list forked in it, or an earlier end was noted and
     * read (`finishEnd`). The one place that acts on it, whoever found it: what is unsaved in the family's folders goes (the text
     * editor's, and what other apps wrote and was never sent), then the screens are told which folders they were (FamilyEnds). Only in
     * folders proven the family's: opened or derived under it here, named by its record or a note, or by an edit's own target. A member
     * list's word proves none.
     * First of all the end is noted, whatever is known of it yet, so that a stop anywhere later is finished by the next check, whatever
     * the server says then. Where the disk won't take the note, the server's word is enough for this run. Only here is the note taken
     * away. Whoever signed in since is told nothing. Whether all of it is gone, and nothing that may name more was unreadable.
     * A member list that is refused is no end: the core's refusal doesn't say whether it is forged, older, or in a form this version
     * can't read. Nor is a check that only failed for now.
     */
    private fun end(groupId: String): Boolean {
        // Another session's phone now: what is unsaved, and the editors open, are none of this one's. Its own check finds the end.
        if (vault.closed) return false
        step?.invoke("end")
        val named = records.named(userId, groupId)
        // Never this account's own drive, whatever names it.
        var workspaces = (everyArea(groupId) + named.folders).filter { !it.equals(vault.ownWorkspaceId, ignoreCase = true) && ownedBy(it, groupId) }
        // One there that couldn't be read then may name more than is known now: it stays as it is.
        fun note() { if (named.end) records.putEnd(userId, groupId, workspaces.map { it.lowercase() }.distinct().sorted()) }
        if (runCatching { note() }.isFailure) return false
        val edits = vault.endFamilyEdits(groupId, workspaces) { found ->
            workspaces = found
            // Before any of it goes: an edit's target is the last thing that names some folders.
            runCatching { note() }
            step?.invoke("drafts")
        }
        val over = vault.removeDrafts(DraftStore.of(vault.context), workspaces) && edits && named.all && records.deleteEnd(userId, groupId)
        step?.invoke("told")
        // Locked meanwhile, too: with the note gone, nothing else tells the editor that waits to open again.
        val another = Shared.session(vault.context)?.let { it.token != vault.api.session.token } == true
        records.unlessOver({ another || vault.closed && !vault.locked }) { FamilyEnds.post(userId, workspaces) }
        return over
    }

    /*
     * An end noted before that isn't finished goes on first, whatever the server says now: they may have been let in again. Where the
     * phone can't say whether there is one, or it can't be finished, the family is refused, and the server asked: its not-member is
     * thrown, an end by itself, and whoever asked lets go of the family on it.
     */
    internal fun finishEnd(groupId: String) {
        val noted = runCatching { records.readEnd(userId, groupId) != null }
        if (noted.isSuccess && (!noted.getOrThrow() || end(groupId))) return
        refuse(groupId)
        api.rosters(groupId, 0)
        throw FamilyRecords.Unsaved()
    }

    /* Tests only: before each step of an end and of the wipe it begins, by its name; what is thrown here is HushOS stopped there. */
    internal var step: ((String) -> Unit)? = null

    /* `knownAreas`, and those this vault or what is kept on this phone has as the family's. */
    private fun everyArea(groupId: String): List<String> =
        (knownAreas(groupId) + vault.familyAreas.filterValues { it.equals(groupId, ignoreCase = true) }.keys + Offline.workspaces(vault.context, groupId).filter { ownedBy(it, groupId) }).distinctBy { it.lowercase() }

    /* The family folders this process or the device record knows of. */
    internal fun knownAreas(groupId: String): List<String> =
        (groupsOf.filterValues { it == groupId }.keys + areasOf[groupId].orEmpty() + records.read(userId, groupId)?.areas.orEmpty())
            .distinct().filter { ownedBy(it, groupId) }

    /*
     * Whether a family folder may be let go of with `groupId`: never one proven another family's (its id derived under that
     * family, seen this process), whatever a member list or a saved record names. A roster's word alone clears nothing.
     */
    private fun ownedBy(workspaceId: String, groupId: String): Boolean =
        groupsOf[workspaceId.lowercase()]?.equals(groupId, ignoreCase = true) != false &&
            vault.familyOf(workspaceId)?.equals(groupId, ignoreCase = true) != false

    /*
     * The folders a device record keeps for `groupId` after an acceptance: every one it already holds (a folder leaves the
     * record only once its copies are forgotten, in openAreas) and those of the chain's proven this family's.
     */
    internal fun keptAreas(groupId: String, chainAreas: Collection<String>): List<String> =
        (records.read(userId, groupId)?.areas.orEmpty() + provenAreas(groupId, chainAreas)).distinctBy { it.lowercase() }.sorted()

    /* The folders of the chain's proven this family's (opened under it). */
    internal fun provenAreas(groupId: String, chainAreas: Collection<String>): List<String> {
        val proven = (areasOf[groupId].orEmpty() + groupsOf.filterValues { it.equals(groupId, ignoreCase = true) }.keys).map { it.lowercase() }.toSet()
        return chainAreas.filter { it.lowercase() in proven }.sorted()
    }

    // Acceptance

    internal sealed interface Acceptance {
        data object Unchecked : Acceptance
        data class Forked(val fork: FamilyFork) : Acceptance
        data object RecordReset : Acceptance
        class Accepted(val chain: AcceptedRosters, val pin: GroupPin) : Acceptance
    }

    /*
     * One acceptance (the web's acceptServed): the settings read first, so the ledger holds their pin as a mark; the
     * record continued from its roster version; a chain that doesn't continue it fetched again from version 1 with the
     * same record. Overtaken is read again quietly, three times. The family guard goes in as one more mark, read afresh
     * for every call, and the guard an acceptance hands back is stored before anything else of it (2.8). The write
     * barrier goes up before the core commits and comes down only once that guard is stored. A list that names keys of this
     * account's the phone doesn't know is judged again with the ones the server has now, before anything of it is stored:
     * they may be from another device, and the record keeps what it says of them.
     */
    internal fun accept(groupId: String): Acceptance {
        var overtaken = 0
        while (true) {
            // Each time: the end that made this ask again may not be finished.
            finishEnd(groupId)
            // Before anything is read or asked: an end another vault or job finds from here on is newer than what this check will hear.
            val drafts = DraftStore.of(vault.context)
            val asked = drafts.generation
            val pinned = vault.familyPin(groupId, look = true)
            val row = records.read(userId, groupId)
            if (row == null && pinned == null) return Acceptance.Unchecked
            var me = vault.ownIdentities()
            val checkedAt = checkTime(now())
            var served = fetchServed(groupId, row?.rosterVersion ?: 0uL)
            val debt = vault.oweFamilyGuard(groupId)
            fun judge() = ledger.acceptServed(me, groupId, row?.envelope, served, vault.heldFamilyGuard(groupId), checkedAt)
            // What the core has committed so far, for a second look that fails: its guard is owed as after any other failure.
            var committed: ServedAcceptance.Accepted? = null
            val answer = try {
                var first = judge()
                if (first is ServedAcceptance.FetchFromVersionOne) {
                    served = fetchServed(groupId, 0uL)
                    first = judge()
                }
                if (first is ServedAcceptance.Accepted && first.chain.ownEntryWrongAt().let { it.isNotEmpty() && it != wrongAsServed[groupId] }) {
                    committed = first
                    vault.servedIdentityKeys()
                    vault.prepareLedger()
                    me = vault.ownIdentities()
                    first = judge()
                    if (first is ServedAcceptance.Accepted) wrongAsServed[groupId] = first.chain.ownEntryWrongAt()
                }
                first
            } catch (error: Exception) {
                committed?.let { done -> done.guard?.let { vault.familyGuardLeft(debt, it, done.chain.pinHistory()) } } ?: vault.familyGuardKept(debt)
                throw error
            }
            if (answer !is ServedAcceptance.Accepted) vault.familyGuardKept(debt)
            when (answer) {
                is ServedAcceptance.Accepted -> {
                    // Its folders are held as family folders whatever follows: a guard that can't be stored refuses the family
                    // (the core then opens none of them) and the barrier holds writes into them, never taken as personal. Only
                    // for the barrier: a roster's word never makes a folder this family's to clear (ownedBy).
                    // A guard that can't be stored stops everything of this acceptance, and the barrier stays up until a stored
                    // guard covers it (this acceptance's debt left owed; another's never discharges it).
                    try {
                        vault.holdAsFamilyWorkspaces(answer.chain.areaKeys().keys, groupId)
                        answer.guard?.let { vault.keepFamilyGuard(groupId, it, answer.chain.pinHistory()) }
                    } catch (error: Exception) {
                        answer.guard?.let { vault.familyGuardLeft(debt, it, answer.chain.pinHistory()) } ?: vault.familyGuardKept(debt)
                        throw error
                    }
                    vault.familyGuardKept(debt)
                    val key = vault.unlockAccount()
                    try {
                        records.put(userId, groupId, FamilyRecords.Row(answer.record, answer.chain.roster().rosterVersion, keptAreas(groupId, answer.chain.areaKeys().keys))) {
                            drafts.stands(asked, userId, answer.chain.areaKeys().keys, key)
                        }
                    } catch (_: FamilyRecords.Ended) {
                        // The answer is older than the end: nothing of it stays, and the server is asked again.
                        ledger.uncommit(groupId, groupId.lowercase() in forked)
                        if (++overtaken >= 3) throw FamilyFailure(servedRaceMessage(false))
                        continue
                    }
                    noteAccepted(groupId, answer.chain)
                    return Acceptance.Accepted(answer.chain, answer.pin)
                }
                is ServedAcceptance.Fork -> return Acceptance.Forked(fork(answer.of, answer.version, answer.sides))
                is ServedAcceptance.RecordUnreadable -> {
                    // Its folders' rows and keys go with it (the sweep takes their copies): nothing it tied stays open.
                    dropRecord(groupId)
                    return Acceptance.RecordReset
                }
                is ServedAcceptance.Overtaken -> if (++overtaken >= 3) throw FamilyFailure(servedRaceMessage(answer.split))
                is ServedAcceptance.FetchFromVersionOne -> throw FamilyFailure("The server sent this family’s member list inconsistently.")
            }
        }
    }

    /* Route 5 from `after` to the head, a page at a time; pages that disagree on the first keys are refused. */
    internal fun fetchServed(groupId: String, after: ULong): ServedChain {
        val rosters = ArrayList<SignedGroupStatement>()
        val signerKeys = HashMap<String, String>()
        var last: RosterPage? = null
        var cursor = after.toInt()
        for (step in 0 until 64) {
            val page = api.rosters(groupId, cursor)
            if (last != null && last.firstKeys != page.firstKeys) throw FamilyFailure("The server sent this family’s member list inconsistently.")
            rosters.addAll(page.rosters)
            signerKeys.putAll(page.signerKeys)
            last = page
            val next = page.next ?: break
            if (next <= cursor) throw FamilyFailure("The server sent a member list page twice.")
            cursor = next
        }
        if (last == null || last.next != null) throw FamilyFailure("This family’s member list is too long to load.")
        return ServedChain(after, last.firstKeys, rosters, last.successions, signerKeys)
    }

    // Family folders

    /*
     * Every family folder route 25 lists for the family, opened in the ledger as the web's worker opens it
     * (`open_family_area`): this account's self-grant when it is at the folder's current version, else the area grant
     * through its granter's keys from route 6. A self-grant the ledger wraps from a current grant is stored (route 23).
     * The key never leaves the ledger. Then the top folder is listed through the ledger. A folder that doesn't open says
     * "Couldn't check this folder's keys", as the web's row.
     */
    internal fun openAreas(groupId: String, chain: AcceptedRosters): List<Pair<FamilyArea, OpenedArea?>> {
        val listed = spaces()[groupId.lowercase()].orEmpty()
        // Only folders whose ids are derived under this family count as its own: never the personal drive, never another family's.
        val family = listed.filter { area -> area.idSeed != null && runCatching { checkId(IdKind.WORKSPACE, groupId, area.idSeed, area.workspaceId) }.isSuccess }
        val proven = family.map { it.workspaceId }.sorted()
        // A folder the family no longer lists (deleted elsewhere): its rows, keys and copies go before anything lets go of
        // the tie between it and the family, so no plaintext of it outlives the last place a cleanup would find it.
        val row = records.read(userId, groupId)
        val kept = Offline.workspaces(vault.context, groupId)
        val dropped = (areasOf[groupId].orEmpty() + row?.areas.orEmpty() + kept).distinct()
            .filter { old -> proven.none { it.equals(old, ignoreCase = true) } && ownedBy(old, groupId) }
        // Let go of only once they are forgotten (never by a closed vault, which forgets nothing).
        val reconciled = if (dropped.isNotEmpty() && !vault.closed) { vault.forgetWorkspaces(dropped); if (vault.rowsGone(dropped)) dropped else emptyList() } else emptyList()
        // What was kept from it goes once this very check ends accepted (acceptedNow), and only when the family doesn't list it
        // at all (one listed with an id that doesn't check couldn't be checked, which deletes nothing).
        unlisted[groupId] = dropped.filter { old -> listed.none { it.workspaceId.equals(old, ignoreCase = true) } }
        areasOf[groupId] = proven
        note(proven, groupId)
        // The record keeps what it held, the folders proven this family's now, less those just forgotten: merged, never
        // replaced, so a folder deleted while the app was closed is still found after a relaunch.
        if (row != null) {
            val kept = (row.areas + proven).distinctBy { it.lowercase() }.filter { area -> reconciled.none { it.equals(area, ignoreCase = true) } }.sorted()
            // Passed on: folders whose ids couldn't be kept are not opened (the guard and the barrier follow the record).
            if (kept != row.areas.sorted() && !records.put(userId, groupId, row.copy(areas = kept))) throw FamilyRecords.Unsaved()
        }
        sweepCopies()
        val served = fetchIdentities(groupId)
        identities[groupId] = served
        val keyVersion = vault.accountKeyVersion()
        return family.map { area ->
            // The top folder is set only once it proved to be this area's own (below): a refused one is never handed out.
            var folder = FamilyArea(area.workspaceId, rotation = area.rotation, changeSeq = area.changeSeq)
            var pinArea: OpenedArea? = null
            try {
                val row = area.grant
                val envelope = row?.let { runCatching { base64urlDecode(it.envelope) }.getOrNull() }
                val grant = if (row != null && envelope != null) {
                    // Without this account's identity at the grant's key version it cannot open; the self-grant still may.
                    val holder = try { vault.identityEnvelope(row.granteeKeyVersion) } catch (error: Exception) { if (transient(error) || error is NotAuthenticated) throw error; null }
                    holder?.let {
                        // The granter's keys only when route 6 serves their identity: an account gone serves none.
                        val granter = served[row.granterUserId.lowercase()]?.takeIf { m -> m.identity != null }
                        ServedAreaGrant(envelope, row.workspaceKeyVersion, row.granteeKeyVersion, row.granterUserId, row.rosterVersion, row.rosterDigest,
                            granter?.identity?.mlDsaPublicKey?.let { k -> runCatching { base64urlDecode(k) }.getOrNull() },
                            granter?.let { m -> SignerHistory(m.identity!!, m.links) }, it)
                    }
                } else null
                val opened = ledger.openFamilyArea(groupId, ServedArea(area.workspaceId, area.idSeed!!, area.workspaceKeyVersion, grant, area.selfGrant), keyVersion)
                opened.selfGrantToStore?.let { own ->
                    try {
                        api.putSelfGrant(groupId, area.workspaceId, own)
                    } catch (error: GroupsApiError) {
                        if (error.isNotMember) throw error
                        // `area-moved` or no answer: the folder is open now; the next sync wraps the current key again.
                    }
                }
                pinArea = opened.opened.pinArea
                folder = folder.copy(opened = true)
                area.root?.let { root ->
                    // The area's own top folder or nothing: a server naming a folder of another workspace (this account's own
                    // drive, another family's) or one inside the area is the family's Couldn't check, never opened by its own
                    // workspace's key path.
                    if (!isAreaRoot(root, area.workspaceId)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
                    // A check may run inside a write, and may be the one that opens the folder again.
                    val item = outsideWrite { vault.openListed(root) }
                    folder = folder.copy(root = root, name = item.name, rootListed = root.parentKeyEpoch == areaWriteVersion(chain, area.workspaceId))
                }
                folder = folder.copy(write = write(opened.opened.reason, folder.rootListed, folder.root != null))
            } catch (error: Exception) {
                if ((error as? GroupsApiError)?.isNotMember == true || transient(error) || error is NotAuthenticated) throw error
                folder = folder.copy(root = null, name = null, write = AreaWrite.READ_ONLY)
            }
            folder to pinArea
        }
    }

    /* Route 6, every page: each member's identity and links, by lowercase user id. */
    internal fun fetchIdentities(groupId: String): Map<String, MemberIdentity> {
        val out = HashMap<String, MemberIdentity>()
        var after: String? = null
        repeat(64) {
            val (page, next) = api.identities(groupId, after)
            page.forEach { out[it.userId.lowercase()] = it }
            after = next ?: return out
        }
        throw FamilyFailure("This family has too many members to load.")
    }

    // The settings pin

    private sealed interface Settled {
        class Done(val latest: AcceptedRosters?) : Settled
        class Forked(val fork: FamilyFork) : Settled
    }

    /*
     * The settings pin brought up to the acceptance (the web's settlePin): never lower, compare and set, and areas only
     * from grants opened here. When the stored pin is ahead or names another history, or another device saved
     * meanwhile, the family is accepted again with the settings read anew, and only that acceptance's pin is saved; four tries.
     * A pin is merged with its own chain's history, so one another device saved meanwhile is never lost unless that chain holds it.
     */
    private fun settle(groupId: String, accepted: GroupPin, chain: AcceptedRosters, opened: List<OpenedArea>): Settled {
        val checked = chain.checked()
        var pin = accepted
        var history = chain.pinHistory()
        var latest: AcceptedRosters? = null
        repeat(4) {
            val current = vault.familyPin(groupId, look = true)
            val merge = mergePin(groupId, current, pin, history, opened)
            if (merge is PinMerge.Merged) {
                if (!pinAhead(current, merge.pin)) return Settled.Done(latest)
                if (vault.saveGroupPin(groupId, current, merge.pin, checked, checkTime(now()))) return Settled.Done(latest)
            }
            // Behind, a conflict, or a save another device won: accept again against what is stored now.
            when (val again = accept(groupId)) {
                is Acceptance.Forked -> return Settled.Forked(again.fork)
                is Acceptance.Accepted -> { pin = again.pin; history = again.chain.pinHistory(); latest = again.chain }
                else -> throw FamilyFailure("This device’s saved check of the family could not be opened.")
            }
        }
        throw FamilyFailure("This is changing somewhere else. Try again.")
    }

    // Not a member

    /*
     * Only after a 404 `not-member`: the ledger's chain and keys, the device record and the folders opened here go. The
     * settings pin and the family guard stay: if the family comes back, they are still marks, and first use is refused.
     * Nothing goes until the core let go of the family, which waits for the guard it hands back to be stored.
     * What was kept on this phone from its folders goes in the same step, noted on disk before the core forgets anything, so
     * a stop anywhere after that is finished at the next start (KeptRemovals; a disk that takes no note has it moved aside
     * first); the person hears of it once, unless they left.
     */
    internal fun wipe(groupId: String) {
        vault.familyState.checkEnded(groupId, ok = false)
        val user = vault.api.session.userId
        val areas = everyArea(groupId)
        if (!end(groupId)) throw FamilyRecords.Unsaved()
        step?.invoke("note")
        val noted = if (vault.closed) null else KeptRemovals.note(vault.context, user, vault.ledgerGeneration, groupId, null, nameOf(groupId), tell = true, hold = true)
        // Nothing goes while the core keeps the family (its guard not stored): the note is taken back, and the next answer tries again.
        val forgotten = try {
            beforeForget?.invoke()
            forgetInCore(groupId)
        } catch (error: Exception) {
            noted?.let { KeptRemovals.drop(vault.context, it) }
            throw error
        }
        if (!forgotten) {
            noted?.let { KeptRemovals.drop(vault.context, it) }
            return
        }
        // Its folders' rows, keys and copies first, then the record that ties them to the family: a stop in between
        // leaves the record, and the next cleanup finds them again.
        step?.invoke("folders")
        vault.forgetWorkspaces(areas, FamilyWords.NOT_IN_FAMILY)
        step?.invoke("kept")
        vault.letGoOfKept(groupId)
        // A session that ended meanwhile let go of nothing: the next start's to finish.
        noted?.let(KeptRemovals::release)
        if (!vault.closed) KeptRemovals.clearLeaving(vault.context, user, groupId)
        // Roster calls kept for a family this account is no longer in can never land: they go with it, before the
        // record (a delete that fails stops the wipe with the record kept, and the next cleanup finds them again).
        step?.invoke("calls")
        outbox.deleteGroup(userId, groupId)
        if (!vault.rowsGone(areas)) throw FamilyRecords.Unsaved()
        // What its folders' lists were owed goes too, and what answers late owes them nothing.
        vault.familyState.endLists(areas, groupId)
        if (runCatching { areas.forEach { vault.familyShares.end(user, it) } }.isFailure) throw FamilyRecords.Unsaved()
        step?.invoke("record")
        records.delete(userId, groupId)
        accepted.remove(groupId.lowercase())
        vault.familyWrites.ended(groupId)
        sweepCopies()
        identities.remove(groupId)
        details.remove(groupId)
        areasOf.remove(groupId)
        chains.remove(groupId)
    }

    /*
     * The core lets go of a family (2.8), store before delete: while the guard this phone holds does not cover the
     * highest chain the session accepted, it drops nothing and hands that guard back; it is stored here and the core
     * asked again. A guard that can't be stored or read throws, and nothing is deleted. False when an acceptance landed
     * in between every time: the wipe waits for the next answer.
     */
    internal fun forgetInCore(groupId: String): Boolean {
        val at = checkTime(now())
        repeat(4) {
            val answer = ledger.forgetGroup(groupId, vault.heldFamilyGuard(groupId), at)
            val pin = answer.guard ?: run {
                // Let go of in the core: nothing is written under its chains any more, so no guard it left is owed.
                vault.familyGuardsForgotten(groupId)
                return true
            }
            if (answer.unreadable) throw GuardUnreadable()
            vault.keepFamilyGuard(groupId, pin, answer.history ?: throw GuardUnsaved())
        }
        return false
    }

    // Verdicts

    /*
     * Who may have written what the family's folders hold, as the core's group verdicts take them (the web's
     * groupWriters): every member route 6 serves, each with this person's pin of them, verified or first-seen; a
     * first-seen pin goes as the family's word (`trustedVia` the family), so keys the member list puts in its place are a
     * key conflict. Built from the current trust set at every judgement. This account's own records go by its own keys.
     */
    private fun groupWriters(served: Map<String, MemberIdentity>, trust: Trust, pins: Map<String, ContactPin>, groupId: String): List<GroupWriter> {
        val me = userId.lowercase()
        fun pinned(id: String): WriterPin? {
            val pin = pins[id.lowercase()] ?: return null
            val digest = pin.mlDsaPublicKeyHash ?: return null
            if (pin.trust != com.hushos.core.PinTrust.VERIFIED && pin.trust != com.hushos.core.PinTrust.SEEN) return null
            return WriterPin(pin.keyVersion, pin.encryptionPublicKey, pin.signingPublicKey, digest, if (pin.trust == com.hushos.core.PinTrust.SEEN) groupId else pin.trustedVia)
        }
        fun personal(id: String): TrustedKeys? = if (id.lowercase() == me) null else trust.keysFor(id)
        val out = HashMap<String, GroupWriter>()
        // `gone` from this answer alone, kept nowhere: said wrongly once, it is right next time.
        for ((id, member) in served)
            out[id] = GroupWriter(member.userId, pinned(id), member.identity, member.identity?.let { member.links }, personal(id), gone = member.identity == null)
        for (id in pins.keys) if (out[id] == null && id != me) out[id] = GroupWriter(id, pinned(id), null, null, personal(id))
        return out.values.toList()
    }

    private fun familyNames(groupId: String, pins: Map<String, ContactPin>): FamilyNames {
        val checked = HashMap<String, String>()
        val vouchedBy = HashMap<String, FamilyNames.Vouched>()
        for ((id, pin) in pins) if (pin.verified) {
            checked[id] = pin.name.ifEmpty { pin.email }
            pin.trustedVia?.let { via -> vouchedBy[id] = FamilyNames.Vouched(pin.name, pin.email, names[via] ?: "a family") }
        }
        val members = details[groupId]?.members.orEmpty().associate { it.userId.lowercase() to FamilyNames.Member(it.name, it.email) }
        return FamilyNames(userId, checked, vouchedBy, names[groupId] ?: "the family", members)
    }

    /*
     * Each item's mark and Info lines: its name and current version judged by the family's member list and this
     * account's own keys, then said as the web says them. Without the writers or the reader every record is
     * "Couldn't check", never clean.
     */
    fun verdicts(nodes: List<NodeView>, groupId: String): List<FamilyVerdict> {
        val by = judging(groupId) ?: return nodes.map { FamilyVerdict.unchecked }
        return nodes.readInParts { node ->
            by.said(listOfNotNull(
                judge(metadataRecord(node), FamilyRecordKind.METADATA, groupId, by.reader, by.writers),
                node.currentVersion?.takeIf { !node.isFolder }?.let { judge(versionRecord(node), FamilyRecordKind.VERSION, groupId, by.reader, by.writers) },
            ))
        }.map { it ?: FamilyVerdict.unchecked }
    }

    /*
     * A family file's versions as the versions list shows them, each judged with the file's name record, as the row's verdict is with
     * its current version (iOS's verdicts(of:in:)): under the key that opens it and at that key's epoch. One that isn't confirmed
     * to have been there when its key ended couldn't be checked, whoever signed it.
     */
    fun verdicts(versions: List<VersionListView>, node: NodeView, groupId: String): List<FamilyVerdict> {
        val by = judging(groupId) ?: return versions.map { FamilyVerdict.unchecked }
        val name = runCatching { judge(metadataRecord(node), FamilyRecordKind.METADATA, groupId, by.reader, by.writers) }.getOrElse { return versions.map { FamilyVerdict.unchecked } }
        return versions.map { version ->
            val row = version.toRead(node)
            val read = runCatching { ledger.versionRead(groupId, by.reader, by.writers, row, node.keyEpoch, null, null) }.getOrNull()
            by.said(listOf(name, judged(read?.takeIf { !version.unsure && it.confirmed && it.content != null }?.verdict, FamilyRecordKind.VERSION, row.version.signer, row.version.rekey?.origin?.signerId)))
        }
    }

    /* Whom a family's records are judged by, as things stand now. */
    private inner class Judging(val groupId: String, val reader: RecordReader, val writers: List<GroupWriter>, val names: FamilyNames, val checked: Boolean) {
        fun said(judged: List<FamilyJudged>) = FamilyLines.verdict(if (checked) judged else judged.map { FamilyLines.asFirstUse(it, groupId) }, names, groupId)
    }

    private fun judging(groupId: String): Judging? {
        val served = identities[groupId] ?: return null
        val (trust, pinList) = runCatching { vault.trustAndPins() }.getOrElse { return null }
        val reader = runCatching { reader() }.getOrElse { return null }
        val pins = pinList.associateBy { it.userId.lowercase() }
        return Judging(groupId, reader, groupWriters(served, trust, pins, groupId), familyNames(groupId, pins), familyChecked(groupId))
    }

    /*
     * The form a family folder record is signed again with when a write carries it over (a rename's name, a replacement's
     * name): the core's `copy_form` over the committed chain, with this account's records by its own keys and everyone
     * else's by the member list and the pins as this phone's guard allows them (trustAndPins: a pin another device saved
     * over other keys never stands in for the guard). Verified stays ordinary, saved from a link stays saved, anything
     * else is re-sealed; unchecked refuses.
     */
    fun prior(record: ServedRecord, workspaceId: String): Integrity {
        val (groupId, writers) = judgingWriters(workspaceId)
        return ledger.copyForm(groupId, reader(), writers, record, null, null)
    }

    /* The same of a name that goes back within a key change or after one, which no record holds up (the core's `key_change_prior`). */
    fun keyChangePrior(record: ServedRecord, workspaceId: String): Integrity {
        val (groupId, writers) = judgingWriters(workspaceId)
        return ledger.keyChangePrior(groupId, reader(), writers, record, null, null)
    }

    /* The family of a folder, and who may have written what it holds; refused while its members aren't known. */
    private fun judgingWriters(workspaceId: String): Pair<String, List<GroupWriter>> {
        val groupId = groupsOf[workspaceId.lowercase()] ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        val served = identities[groupId] ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        val (trust, pinList) = vault.trustAndPins()
        return groupId to groupWriters(served, trust, pinList.associateBy { it.userId.lowercase() }, groupId)
    }

    /* What a comparison of what key changes replaced in the folder goes by (vault/Replaced.kt). */
    internal fun replacedGround(workspaceId: String): ReplacedGround {
        val (groupId, writers) = judgingWriters(workspaceId)
        return ReplacedGround(groupId, reader(), writers, vault.identities(strict = true))
    }

    private fun reader(): RecordReader {
        val all = vault.identities(strict = true)
        return RecordReader(userId, TrustedKeys(base64urlDecode(all[0].signingPublicKey), all.drop(1).map { base64urlDecode(it.signingPublicKey) }))
    }

    private fun judge(record: ServedRecord, kind: FamilyRecordKind, groupId: String, reader: RecordReader, writers: List<GroupWriter>): FamilyJudged {
        val verdict = runCatching { ledger.recordVerdict(groupId, reader, writers, record, null, null) }.getOrNull()
        return judged(verdict, kind, record.signer, record.rekey?.origin?.signerId)
    }

    /* `verdict`: null where it couldn't be told. `origin`: who wrote it, where a key change signed it again. */
    private fun judged(verdict: RecordVerdict?, kind: FamilyRecordKind, signer: String?, origin: String?): FamilyJudged = when (verdict) {
        null -> FamilyJudged(kind, GroupVerdict.UNCHECKED, null, signer, null)
        is RecordVerdict.Signed -> FamilyJudged(kind, verdict.verdict.verdict, verdict.verdict.via, signer, null)
        // A re-keyed record's verdict is its origin's; its own signer is the re-keyer.
        is RecordVerdict.Rekeyed -> FamilyJudged(kind, verdict.verdict.origin.verdict, verdict.verdict.origin.via, signer,
            RekeyNote(origin, signer, verdict.verdict.rekeyer.verdict, verdict.verdict.bound, verdict.verdict.rekeyer.via))
    }

    // Shapes

    private fun view(groupId: String, chain: AcceptedRosters, areas: List<FamilyArea>, reset: Boolean): FamilyView {
        val roster = chain.roster()
        // A list whose policies don't read is shown as the default (off) and changed by nobody here.
        val policies = runCatching { chain.policies() }.getOrElse { com.hushos.core.GroupPolicies(com.hushos.core.SharingPolicy.OFF, true) }
        val owners = ledger.foreignListings().filter { it.groupId.equals(groupId, ignoreCase = true) }.groupingBy { it.openedBy }.eachCount()
        return FamilyView(
            groupId, roster.rosterVersion, chain.rosterDigest(), chain.groupKeyVersion(),
            roster.members.filter { it.status == MemberStatus.ACTIVE }.map { FamilyMember(it.userId, it.roles.map(::role), commitment(it), it.sinceVersion) },
            areas, reset, chain.ownEntryWrongAt().isNotEmpty(), chain.ownEntryBehindAt().isNotEmpty(),
            owners.map { ForeignNotice(it.key, it.value) }.sortedBy { it.owner.orEmpty() },
            policies.sharing, policies.unknownPolicies, runCatching { chain.mayShare(userId) }.getOrDefault(false), policies.standIn,
        )
    }

    companion object {
        /* Reads of the server alone that a family call asks for beside another (stageCall's members' keys). */
        internal val reads: java.util.concurrent.ExecutorService =
            java.util.concurrent.Executors.newCachedThreadPool { work -> Thread(work, "family-reads").apply { isDaemon = true } }
        /*
         * One family pass (FamiliesModel.refreshFamilies: route 2, then every family listed): route 25 answers for every
         * family of the account at once, so the pass asks for it once rather than once per family. The answer belongs to
         * the pass's own coroutine (`pass()`, a context element that follows it onto the threads it runs on): no other
         * sync sees it, an act's own sync after it lands included, and it is gone when the pass ends however it ends.
         */
        class PassSpaces {
            @Volatile var spaces: Map<String, List<SpaceArea>>? = null
            /* `FamilySync.landings` when it was asked for: a call that lands since makes it stale. */
            @Volatile var landingsAt = -1L
        }
        private val passSpaces = ThreadLocal<PassSpaces?>()

        fun pass(): kotlin.coroutines.CoroutineContext = passSpaces.asContextElement(PassSpaces())

        /* What a member check says instead of its words when the family isn't accepted as shown (null: the words show). */
        fun checkProblem(state: FamilyState): String? = when (state) {
            is FamilyState.Accepted -> null
            is FamilyState.Fork -> "This family looks different on this device. Check it from the family page."
            is FamilyState.Failed -> state.words
            FamilyState.Wiped -> FamilyWords.NOT_IN_FAMILY
            FamilyState.Waiting, FamilyState.Unchecked -> GuardWords.UNREADABLE
        }

        /* The words a refused family's folder says: its state's, or "open again". */
        fun checkWordsOf(state: FamilyState?): String = when (state) {
            is FamilyState.Failed -> state.words
            FamilyState.Wiped -> FamilyWords.NOT_IN_FAMILY
            else -> FamilyWords.OPEN_AGAIN
        }

        /*
         * No answer, by one list for all that asks about a family (as the web's): no connection, none in time, or a server
         * that can't for now (`noAnswer`). Nothing is known then that wasn't, so what is open stays, and a retry may pass. Anything
         * else the server said is its answer, one this app doesn't know included. A refusal without HushOS's own code is from
         * something in front of it (a proxy, a hotel's sign-in page), and none.
         */
        fun transient(error: Throwable): Boolean = unanswered(error) || noAnswer(error)

        /*
         * Whether work that waits is tried again: after no answer, and where the app itself could make nothing of one (its own
         * errors of 500 and up, or its reader's `UnreadAnswer`) or the file store failed. Of what may stay open that says nothing: `transient` does.
         */
        fun mayPass(error: Throwable): Boolean = transient(error) || error is com.hushos.app.data.drive.UnreadAnswer || (error is ApiError && busy(error.status))

        /* A request that got no answer: nothing was refused, so nothing is taken away. */
        fun unanswered(error: Throwable): Boolean = when (error) {
            is GroupsApiError -> error.status == 0
            is Unreachable, is AuthUnreachable, is java.io.IOException, is kotlinx.coroutines.CancellationException -> true
            else -> false
        }

        /* No answer, but something came in its place, from whichever route the check asked. */
        private fun isPage(error: Throwable): Boolean =
            (error as? GroupsApiError)?.page == true || (error as? AuthUnreachable)?.page == true || (error as? Unreachable)?.page == true

        /* A family area's top folder: a folder of that very workspace, at its top (no parent, or the workspace itself). */
        fun isAreaRoot(root: NodeView, workspaceId: String): Boolean =
            root.workspaceId.equals(workspaceId, ignoreCase = true) && root.isFolder && (root.parentId == null || root.parentId.equals(workspaceId, ignoreCase = true))

        /* A check time as pins carry it: ISO 8601 UTC to the millisecond, as the web's toISOString. */
        fun checkTime(at: Instant): String = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'")
            .withZone(java.time.ZoneOffset.UTC).format(at.truncatedTo(ChronoUnit.MILLIS))

        /* The key commitment of an entry's four keys (the web's entryCommitment): null for digests that don't decode. */
        fun commitment(entry: RosterMember): String? {
            val mlDsa = runCatching { digestHex(entry.mlDsaPublicKeyDigest) }.getOrNull() ?: return null
            val kem = runCatching { digestHex(entry.kemPublicKeyDigest) }.getOrNull() ?: return null
            return keyCommitment(PinKeys(entry.keyVersion, entry.encryptionPublicKey, entry.signingPublicKey, mlDsa, kem, ""))
        }

        /* Why this person can't leave or step back yet: someone else must hold the role first (the web's copy.ts). */
        const val ORGANIZER_FIRST = "Make someone else the organizer first."
        const val MANAGER_FIRST = "Let someone else manage the family first."

        /*
         * Why this person can't leave now, by the rule the server applies (the web's leaveBlocker), from route 3's members, or
         * null when Leave family can be offered. The last one in a family may always leave: that ends it.
         */
        fun leaveBlocker(userId: String, members: List<GroupDetail.Member>): String? {
            val active = members.filter { it.state == "active" }
            val me = active.firstOrNull { it.userId.equals(userId, ignoreCase = true) } ?: return null
            val others = active.filter { it !== me }
            if (others.isEmpty()) return null
            fun held(role: String) = others.any { role in it.roles }
            if ("billing" in me.roles && !held("billing")) return ORGANIZER_FIRST
            if ("members" in me.roles && !held("members")) return MANAGER_FIRST
            return null
        }

        /* A leave the server refused, in the web's words (copy.ts errorCopy); the payer's in the server's own, as it names where. */
        fun leaveWords(error: GroupsApiError): String = when (error.code) {
            "organizer" -> ORGANIZER_FIRST
            "last-holder" -> MANAGER_FIRST
            "payer" -> error.message ?: error.words
            else -> error.words
        }

        /* The web's names for roles (rolesLine reads `billing` and `members`). */
        fun role(role: GroupRole) = when (role) {
            GroupRole.BILLING -> "billing"
            GroupRole.DATA_ADMIN -> "data-admin"
            GroupRole.GUARDIAN -> "guardian"
            GroupRole.MEMBERS -> "members"
            GroupRole.RECOVERY -> "recovery"
        }

        /*
         * How a member reads in a list: the roles in words, never colour alone (the web's
         * rolesLine). An organizer reads "Organizer" alone: "Manages the family" beside it only
         * said it again.
         */
        fun rolesLine(roles: List<String>): String = when {
            "billing" in roles -> "Organizer"
            "members" in roles -> "Manages the family"
            else -> "Member"
        }

        fun fork(of: ForkOf, version: ULong, sides: List<MarkSide>) = FamilyFork(of == ForkOf.ROSTER, version, sides.map { side ->
            FamilyFork.Side(side.digest, side.from.map {
                when (it) {
                    MarkSource.PIN -> "your account’s earlier check"
                    MarkSource.PAIR -> "the family check you made"
                    MarkSource.CACHE -> "this device’s earlier check"
                    MarkSource.JOIN -> "the join code you compared"
                    MarkSource.SERVED -> "what the server shows now"
                }
            })
        })

        /* As the web's areaWrite: what the ledger found, and whether the top folder opened at the latest version. */
        fun write(reason: AreaBlock?, rootListed: Boolean, root: Boolean): AreaWrite = when {
            reason == AreaBlock.NO_GRANT_AT_LATEST -> AreaWrite.READ_ONLY
            reason == AreaBlock.SERVER_BEHIND || reason == AreaBlock.SERVER_AHEAD -> AreaWrite.KEYS_CHANGED
            rootListed -> AreaWrite.WRITABLE
            root -> AreaWrite.KEYS_CHANGED
            else -> AreaWrite.READ_ONLY
        }

        /* Present but unreadable is a signature that cannot hold, as the web reads it. */
        internal fun signature(value: Any?): ByteArray? = (value as? String)?.let { runCatching { base64urlDecode(it) }.getOrDefault(ByteArray(0)) }

        internal fun rekey(raw: JSONObject?): ServedRekey? {
            raw ?: return null
            val origin = raw.optJSONObject("origin") ?: JSONObject()
            fun bytes(name: String) = runCatching { base64urlDecode(origin.getString(name)) }.getOrDefault(ByteArray(0))
            return ServedRekey(ServedOrigin(bytes("envelope"), origin.optJSONObject("signer")?.optString("id")?.ifEmpty { null },
                signature(origin.opt("signature")), bytes("keyEnvelope")), signature(raw.opt("signature")) ?: ByteArray(0))
        }

        internal fun metadataRecord(served: NodeView): ServedRecord {
            // Read back first, or refused (RowUnread): never judged as a record without an envelope or a signature.
            val node = served.whole()
            val raw = runCatching { JSONObject(node.rawJson) }.getOrNull()
            return ServedRecord(
                RecordStatement.Metadata(MetadataStatement(node.workspaceId, node.id, if (node.isFolder) NodeKind.FOLDER else NodeKind.FILE, node.metadataVersion)),
                node.keyEpoch, runCatching { base64urlDecode(node.metadataEnvelope) }.getOrDefault(ByteArray(0)), node.metadataSigner?.id,
                signature(node.metadataSignature), rekey(raw?.optJSONObject("metadataRekey")),
            )
        }

        internal fun versionRecord(served: NodeView): ServedRecord {
            val node = served.whole()
            val version = node.currentVersion!!
            val raw = runCatching { JSONObject(node.rawJson).optJSONObject("currentVersion") }.getOrNull()
            return ServedRecord(
                RecordStatement.Version(VersionStatement(node.workspaceId, node.id, version.id, version.objectId, version.contentSuite)),
                node.keyEpoch, runCatching { base64urlDecode(version.contentKeyEnvelope) }.getOrDefault(ByteArray(0)), version.signer?.id,
                signature(version.signature), rekey(raw?.optJSONObject("rekey")),
            )
        }
    }
}
