package com.hushos.app.ui.families

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.app.data.drive.areasRead
import com.hushos.app.data.families.FamilyMark
import com.hushos.app.data.families.FamilyRemovedNow
import com.hushos.app.data.families.LIST_WAIT_MS
import com.hushos.app.data.families.createFolder
import com.hushos.app.data.families.deleteFolder
import com.hushos.app.data.families.askTakeover
import com.hushos.app.data.families.letGoOfRemovals
import com.hushos.app.data.families.resumeTakeover
import com.hushos.app.data.families.takeOver
import com.hushos.app.data.families.newKeysDue
import com.hushos.app.data.families.removeMember
import com.hushos.app.data.families.runDue
import com.hushos.app.data.families.largerKeyDue
import com.hushos.app.data.families.FamilyListFailure
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.FamilyVerdict
import com.hushos.app.data.families.FamilyView
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.families.GroupDetail
import com.hushos.app.data.families.GroupSummary
import com.hushos.app.data.families.GroupsApiError
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.drainFamilyPurged
import com.hushos.app.data.vault.drawn
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.forgetFamilyCopies
import com.hushos.app.data.families.walk
import com.hushos.app.data.families.resumeOutbox
import com.hushos.app.data.families.pending
import com.hushos.app.data.families.invitations
import com.hushos.app.data.families.accountsChanged
import com.hushos.app.data.families.letBackIn
import com.hushos.app.data.families.leftForUpdate
import com.hushos.app.data.families.letIn
import com.hushos.app.data.families.newKeysDue
import com.hushos.app.data.families.invitedRoles
import com.hushos.app.data.families.turnDown
import com.hushos.app.data.families.cancelInvitation
import com.hushos.app.data.families.invite
import com.hushos.app.data.families.renameFamily
import com.hushos.app.data.families.dropKeptAdmission
import com.hushos.app.data.families.walkTarget
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.families.changeRole
import com.hushos.app.data.families.handOver
import com.hushos.app.data.families.finishHandingOver
import com.hushos.app.data.families.StandInChange
import com.hushos.app.data.families.changeStandIn
import com.hushos.app.data.families.setSharing
import com.hushos.app.data.families.standInsOffered
import com.hushos.app.data.families.seeFamilyShares
import com.hushos.app.data.families.settleOwedRemovals
import com.hushos.app.data.families.outsideShares
import com.hushos.app.data.families.endOutside
import com.hushos.app.data.families.familyItemNamed
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.FamilyTags
import com.hushos.app.data.drive.tags
import com.hushos.app.data.drive.trashFromDevice
import com.hushos.app.ui.drive.thumbnailItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/* What stands in a family folder's place when it can't be listed: its family's words, or a removal. */
sealed interface FamilyProblem {
    data class Words(val words: String) : FamilyProblem
    data object Removed : FamilyProblem
}

/*
 * Which family each folder on screen is in, for the session (iOS's familyRoots, familyFolders and familyAreaGroups): a
 * top folder by route 25, a folder listed inside a family folder by its workspace, kept when its listing is dropped, so a
 * removal stays said in nested folders, in folders an earlier clear (a refusal, a fork) already dropped, and for a
 * listing that lands after it. Only grows; folders only (a file here would be asked for as a folder by every recovery).
 */
class FamilyFolders {
    /* Each family folder's workspace, lowercase, to its family. */
    val areas = java.util.concurrent.ConcurrentHashMap<String, String>()
    private val roots = java.util.concurrent.ConcurrentHashMap<String, String>()
    /* Each family folder's workspace, by its id (a top folder's from route 25, others from the listing they were in). */
    private val spaces = java.util.concurrent.ConcurrentHashMap<String, String>()
    private val folders = java.util.concurrent.ConcurrentHashMap<String, String>()

    fun noteAreas(found: Map<String, String>) { areas.putAll(found.mapKeys { it.key.lowercase() }) }
    fun noteRoot(rootId: String, groupId: String, workspaceId: String? = null) {
        roots[rootId.lowercase()] = groupId
        workspaceId?.let { spaces[rootId.lowercase()] = it }
    }

    /* The workspace a family folder is in, as this family listed it; never guessed from another workspace's row by the same id. */
    fun workspaceOfFolder(folderId: String): String? = spaces[folderId.lowercase()]

    fun groupOfWorkspace(workspaceId: String): String? = areas[workspaceId.lowercase()]

    /* The family folders' workspaces kept against a family. */
    fun workspacesOf(groupId: String): Set<String> = areas.filterValues { it == groupId }.keys

    /* The family a folder is in: a top folder by route 25, a folder seen in one, else by the workspace of its row. */
    fun groupOf(folderId: String, workspaceOf: (String) -> String?): String? =
        roots[folderId.lowercase()] ?: folders[folderId.lowercase()] ?: workspaceOf(folderId)?.let(::groupOfWorkspace)

    /* A folder listed, and the folders in it, kept against their family. */
    fun listed(folderId: String, children: List<Opened>, workspaceOf: (String) -> String?) {
        groupOf(folderId, workspaceOf)?.let { folders[folderId.lowercase()] = it }
        for (child in children) if (child.isFolder && groupOfWorkspace(child.node.workspaceId) != null) spaces[child.id.lowercase()] = child.node.workspaceId
        for (child in children) if (child.isFolder) groupOfWorkspace(child.node.workspaceId)?.let { folders[child.id.lowercase()] = it }
    }

    /*
     * The folders a family's clear says its words in: every folder on screen that holds its items, the folders among
     * those items, its top folders, and every folder kept against it before (an earlier clear's included).
     */
    fun cleared(groupId: String, shown: Map<String, List<Opened>>, tops: Collection<String>): Set<String> {
        val ids = HashSet<String>(tops.map { it.lowercase() })
        for ((folderId, items) in shown) {
            val family = items.filter { groupOfWorkspace(it.node.workspaceId) == groupId }
            if (family.isNotEmpty()) ids.add(folderId.lowercase())
            family.filter { it.isFolder }.forEach { ids.add(it.id.lowercase()) }
        }
        ids.addAll(folders.filterValues { it == groupId }.keys)
        ids.addAll(roots.filterValues { it == groupId }.keys)
        for (id in ids) folders[id] = groupId
        return ids
    }

    /* `opened`: the drive it was opened in, where that is known. A share's folder may have the id of a family's. */
    fun isFamilyFolder(folderId: String, opened: String? = null, workspaceOf: (String) -> String?) = groupOf(folderId, workspaceOf) != null &&
        (opened == null || groupOfWorkspace(opened) != null || (workspaceOfFolder(folderId) ?: workspaceOf(folderId))?.equals(opened, ignoreCase = true) != false)

    /*
     * Every row of a family whose copies a wipe removes: what is listed now and every node the session opened of the
     * family's folders (`opened`, the vault's family nodes to their workspace), so a file opened, then deleted by another
     * member and dropped from a later listing, still loses its plaintext copy and thumbnail.
     */
    fun wipeIds(groupId: String, shown: Map<String, List<Opened>>, opened: Map<String, String>): Set<String> =
        shown.values.flatten().filter { groupOfWorkspace(it.node.workspaceId) == groupId }.map { it.id }.toSet() +
            opened.filterValues { groupOfWorkspace(it) == groupId }.keys
}

/*
 * What the families need of the drive beside them (DriveViewModel): the session's vault, its state, and where a family
 * operation's work runs. A test stands in for it with vaults of its own.
 */
interface FamilyHost {
    val currentVault: Vault?
    val cacheDir: File
    val state: StateFlow<DriveState>
    val familyScope: CoroutineScope
    /* Whether somebody is here, for a stand-in's takeover (Here.kt). */
    val here: com.hushos.app.data.families.Here? get() = null
    fun item(id: String): Opened?
    /* A row of a workspace by its id, for what is drawn: none once the session is over. */
    fun itemIn(workspaceId: String, id: String): Opened? = currentVault?.drawn { it.item(workspaceId, id) }
    fun updateState(change: (DriveState) -> DriveState)
    fun lostSession()
    /* This account isn't in `groupId` any more: what the drive queued into its folders ends (TransferQueue.endFamily). */
    fun familyEnded(groupId: String) {}
    /* A family's clear: the zip open from one of its workspaces or items closes, its downloads stopped (DriveViewModel). */
    fun closeArchiveIn(workspaces: Set<String>, nodes: Set<String>) {}
    /* A family folder this phone no longer has takes what was said of items put right in it with it. */
    fun forgetRestoredIn(workspaces: Collection<String>) {}
    /* Whether the account is in a family now: the background walks (FamilyWalkWork) scheduled, or cancelled. */
    fun familyWork(inFamily: Boolean) {}
    /* A walk is due, or one stopped: the background work runs once soon, so it finishes with the app closed. */
    fun walkSoon() {}
    /* A line for the person (a leave that landed): briefly, or until read. */
    fun notice(text: String, untilRead: Boolean) {}
    /* A line kept on disk until read: `read` is called once the person closes it. */
    fun noticeUntilRead(text: String, read: () -> Unit) = notice(text, untilRead = true)
    /* The account's storage and plan changed (a leave ended the family's pool and plan for it): read them again. */
    fun accountChanged() {}
    /* Someone's account changed since this phone pinned them: the changed-account notice (ContactStep.Changed). */
    fun accountChangedFor(change: com.hushos.app.data.trust.AccountChange) {}
    /* A pin moved: whom signatures count for is loaded again, and what was shared with them sealed again. */
    fun trustMoved() {}
    /* A family's state was shown: the in-app viewer closes if what it read was overtaken by a proof or a forget. */
    fun recheckViewer() {}
}

/* Invite someone's dialog, kept by the model so a rotation or a fold redraws it as it was. */
/* The address typed is the model's, never the screen's saved state: it goes with the session (reset), never into a bundle. */
/* `manages`: Let them manage the family, which the invitation's signed statement asks for (`members`). */
data class InviteAsk(val groupId: String, val busy: Boolean = false, val error: String? = null, val email: String = "", val manages: Boolean = false)

/*
 * Let them in, asked once for someone waiting (the web's Let them in dialog): `roles` is what their invitation's signed
 * statement gives as this phone checks it, null until checked (the dialog shows once it is, or once the check failed:
 * `failed`, with Try again, Let them in held back until a check answers).
 */
/* `check`: which check of the invitation this is, so a later one's (Try again) is never taken for an earlier one's. */
data class LetInAsk(val groupId: String, val person: com.hushos.app.data.families.PendingPerson, val roles: List<com.hushos.core.GroupRole>? = null,
                    val failed: Boolean = false, val check: Long = 0) {
    /* Whether the dialog says they'll manage the family; null while unchecked. */
    val manages: Boolean? get() = roles?.contains(com.hushos.core.GroupRole.MEMBERS)
}

/*
 * A tapped "waiting to join" notice: whose Let them in opens once the family's waiting list is read (`waiting` null: whoever
 * has waited longest and can be let in).
 */
data class LetInOpening(val groupId: String, val waiting: String?)

/*
 * Which check of a member opens, from a row or from Check it's {first} first (6.10): their own twelve words when their
 * account changed, or after a family check over keys that changed since; otherwise the family check. True for their own.
 */
fun personalCheck(userId: String, standing: com.hushos.app.data.families.MemberStanding?, checkedWith: String?): Boolean =
    standing == com.hushos.app.data.families.MemberStanding.CHANGED ||
        (checkedWith?.equals(userId, ignoreCase = true) == true && standing != com.hushos.app.data.families.MemberStanding.VERIFIED)

/* A role change asked for on a member's row (the web's RoleChange): letting them manage, stopping it, or the handover. */
enum class RoleKind { MANAGE, STOP, ORGANIZER, FINISH, STAND_IN, NO_STAND_IN, ASK_TAKEOVER }
/* `replaces`: whom STAND_IN replaces, as the question says. */
data class RoleAsk(val groupId: String, val member: com.hushos.app.data.families.FamilyMemberRef, val kind: RoleKind,
                   val replaces: com.hushos.app.data.families.FamilyMemberRef? = null)

/*
 * One waiting person's row: Let them in or Not now under way, its words, and an earlier Let them in kept for other keys, with
 * the roles the dialog showed for the one it held back (`shown`), which Drop it and let them in is held to.
 */
data class WaitingRow(val busy: String? = null, val error: String? = null, val keptOther: Boolean = false, val shown: List<com.hushos.core.GroupRole>? = null)

/*
 * The leave dialog's state, kept by the model so a rotation or a fold redraws it as it was: whose family, a request under
 * way (a second press sends nothing), the lapsed plans the server named (confirmed by id on the next press), and the
 * refusal's words.
 */
/*
 * Remove from family on screen (the web's RemoveDialog): asked once, then a sheet that shows the removal going hold, finish
 * (only when an earlier key change was running), remove; when someone paused this manager's changes it says so, and when
 * that someone is the person being removed (they manage the family too), it offers to stop them managing first.
 */
/* `confirmed`: their entry as the row showed it (version, roles, keys), which the removal is bound to. */
data class RemovalSheet(val groupId: String, val member: com.hushos.app.data.families.FamilyMemberRef, val confirmed: com.hushos.app.data.families.FamilyMember, val phase: RemovalPhase)
sealed interface RemovalPhase {
    data object Confirm : RemovalPhase
    /* A lapsed plan they pay for ends with the removal: asked first, nothing changed yet. */
    /* `carried`: the removal as it stood, its bindings handed on to the confirmation (removeMember's `carried`). */
    data class ConfirmPlan(val line: String, val ids: List<String>, val demote: Boolean, val carried: com.hushos.app.data.families.FamilyOutbox.Removal? = null) : RemovalPhase
    data class Running(val step: com.hushos.app.data.families.RemovalStep, val demote: Boolean, val finished: Boolean) : RemovalPhase
    data class Done(val end: com.hushos.app.data.families.RemovalEnd, val demoted: Boolean, val finished: Boolean) : RemovalPhase
    data class Error(val words: String) : RemovalPhase
}

/* Delete family folder's confirmation on screen: which folder, and the request under way or what it was refused with. */
data class FolderAsk(val groupId: String, val workspaceId: String, val name: String, val busy: Boolean = false, val error: String? = null,
    /* Refused for what came in through links since: asked again, with what waits now. */
    val again: com.hushos.app.ui.sharing.AskedAgain? = null)

/* Rename on a family folder's row: its top folder, the name as it was and as typed, while it is saved, and its refusal. */
data class FolderRenameAsk(val groupId: String, val workspaceId: String, val rootId: String, val was: String, val name: String = was, val busy: Boolean = false, val error: String? = null)

/* Rename family on the family page: the name as it was and as typed, while it is saved, and its refusal. */
data class FamilyRenameAsk(val groupId: String, val was: String, val name: String = was, val busy: Boolean = false, val error: String? = null)

/* New family folder on screen: the name as typed, while it is made, and its refusal. */
data class NewFolderAsk(val groupId: String, val name: String = "", val busy: Boolean = false, val error: String? = null)

/* Leaving, asked. `again`: refused for what waits in its folders, sent through links: so they are its last one, whatever this phone knew. */
data class LeaveAsk(val groupId: String, val busy: Boolean = false, val plans: List<com.hushos.app.data.families.FamilyLapsedPlan> = emptyList(), val error: String? = null,
    val again: com.hushos.app.ui.sharing.AskedAgain? = null)

/* A family folder's key change as its family's page shows it: how many items this phone re-keyed, and why it stopped. */
/* `waiting`: no failure, but items with a share or link wait for the folder's list of shares, said as what comes next. */
data class WalkShown(val groupId: String, val done: Int, val error: String?, val waiting: String? = null)

/* Sharing on the family page: the setting being changed (and, narrowing it, asked first), and a share or link being ended. */
data class SharingAsk(val groupId: String, val to: com.hushos.core.SharingPolicy, val busy: Boolean = false)
data class EndAsk(val groupId: String, val share: com.hushos.app.data.families.OutsideShare, val busy: Boolean = false)

/* The session a families operation began in: every nested call and every step after a suspension checks this one. */
typealias FamilySession = SessionToken<Vault>

/*
 * Families on this phone, beside the drive (iOS's DriveStore+Families): route 2's list, each family's last sync and the
 * page it draws, which folders are whose, the marks of what they hold, and the sheets that must outlive the screen that
 * started them (the invitation, a member's check). Every rule is FamilySync's; this keeps the screens' state.
 *
 * Every operation captures its session once, at its outermost entry, and passes it down: a request runs only for that
 * session, and what it answers (rows, a refusal, a 401) is published only while that session is still the current one.
 */
class FamiliesModel(private val model: FamilyHost, private val now: () -> Long = System::currentTimeMillis) {
    private val gate = SessionGate { model.currentVault }
    /* The families' list was last answered with a no (FamilyListFailure): until one comes, no check of a family alone opens it. */
    private var listRefused = false
    init {
        // What this session's repairs of a folder's list of shares left off, told to the manager whose device did it. Heard for
        // as long as the screens' scope lasts: the object that tells outlives every model.
        val stop = com.hushos.app.data.families.FamilySharesEnding.listen { sayEnding() }
        model.familyScope.coroutineContext[kotlinx.coroutines.Job]?.invokeOnCompletion { stop() }
    }
    var list by mutableStateOf<List<GroupSummary>?>(null)
        private set
    /* Whether this server serves families: null until route 2 answers, false once it said it has none (404/501). */
    var served by mutableStateOf<Boolean?>(null)
        private set
    val states = mutableStateMapOf<String, FamilyState>()
    /* Each family's name as route 2 last listed it, kept after it stops listing one (a removal's page names it). */
    val names = mutableStateMapOf<String, String>()
    /* The last accepted view of each family, kept while no answer leaves what was opened open. */
    val shown = mutableStateMapOf<String, FamilyView>()
    val details = mutableStateMapOf<String, GroupDetail>()
    /* While somebody takes a family over: whether this account can still sign there, as its last check found (OwnKeys). */
    val stopKeys = mutableStateMapOf<String, com.hushos.app.data.families.OwnKeys>()
    /* Each family's plan as last read here, with this account's own figures for what is free. */
    val plans = mutableStateMapOf<String, com.hushos.app.data.families.FamilyPlan.Read>()
    /* The newest question about each: only its answer counts. */
    private val planReads = HashMap<String, Int>()
    val syncing = mutableStateMapOf<String, Boolean>()
    /* Each family's check while it is out, for one that must wait for it to end (catchUp). */
    private val syncDone = java.util.concurrent.ConcurrentHashMap<String, kotlinx.coroutines.CompletableJob>()
    /* The family folders whose tag lists were last read (refreshTags): a change to the set reads them again. */
    private var tagPlacesSeen: Set<String> = emptySet()
    /* Moved after every finished check of a family: the member labels are read again. */
    val refreshed = mutableStateMapOf<String, Int>()
    val problems = mutableStateMapOf<String, FamilyProblem>()
    var folders = FamilyFolders()
        private set
    private val verdicts = FamilyVerdicts { folders.groupOfWorkspace(it) }
    private val checkedAt = HashMap<String, Long>()
    /* When the last pass over every family began checking them. A list read alone doesn't move it. */
    private var syncedAt = 0L
    /* When the server was asked for the families it last listed (System.nanoTime), and whether one this phone knows is left that it neither listed nor said is over. */
    private class Listing(val asked: Long, val unsettled: Boolean)
    private var listing: Listing? = null
    /* The list being asked for now: whose session's, when it was asked, and over once it is answered. */
    private class ListRun(val session: FamilySession, val asked: Long) { val done = kotlinx.coroutines.Job() }
    private var listRun: ListRun? = null
    private data class Found(val listed: List<GroupSummary>, val gone: List<FamilySync.Revised>, val unsettled: List<String>, val unlisted: Set<String>)
    /* When each family's last answered check began (System.nanoTime). */
    private val asked = HashMap<String, Long>()
    private var ticks = 0
    /* Join screens open per family (a count): while any is open the screen owns the family; background checks wait. */
    private val joining = HashMap<String, Int>()

    /* A manager's view of each family: who waits to be let in (route 16) and the invitations still open (route 12). */
    val waiting = mutableStateMapOf<String, List<com.hushos.app.data.families.PendingPerson>>()
    val invitations = mutableStateMapOf<String, List<com.hushos.app.data.families.OpenInvitation>>()
    /* Each waiting person's row, by family and person. */
    val waitingRows = mutableStateMapOf<String, WaitingRow>()
    var inviting by mutableStateOf<InviteAsk?>(null)
        private set
    /* Not now's and Cancel invitation's confirmations on screen. */
    var turningDown by mutableStateOf<Pair<String, com.hushos.app.data.families.PendingPerson>?>(null)
    var cancelling by mutableStateOf<Pair<String, com.hushos.app.data.families.OpenInvitation>?>(null)

    private fun rowKey(groupId: String, userId: String) = groupId.lowercase() + "|" + userId.lowercase()
    fun waitingRow(groupId: String, userId: String): WaitingRow = waitingRows[rowKey(groupId, userId)] ?: WaitingRow()

    /* Whether this account manages the family, as route 2 says: what the screens offer (the server and the core still judge). */
    fun manages(groupId: String): Boolean = list?.firstOrNull { it.id == groupId }?.let { it.state == "active" && "members" in it.roles } == true

    /*
     * A manager's family page: whatever the outbox kept for the family sent again first (a Let them in that got no answer
     * before a lock or a relaunch), then who waits and the invitations still open read again. In the families' scope,
     * never the caller's: a page left mid-resume (its effect cancelled) still has what each kept call came to said and the
     * lists read, since a refused call's entry is deleted once its words are handed over. The caller waits for it.
     */
    suspend fun loadManaged(groupId: String, session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        model.familyScope.async { resumeManaged(groupId, s) }.await()
    }

    private suspend fun resumeManaged(groupId: String, s: FamilySession) {
        val summary = list?.firstOrNull { it.id == groupId } ?: return
        if (!manages(groupId)) return
        val known = waiting[groupId].orEmpty()
        val members = details[groupId]?.members.orEmpty()
        val names = { userId: String ->
            (known.firstOrNull { it.userId.equals(userId, ignoreCase = true) }?.name ?: members.firstOrNull { it.userId.equals(userId, ignoreCase = true) }?.name)
                ?.let { com.hushos.app.data.trust.firstNameOf(it) }
        }
        // Each refusal is all that's left of its call: said as the outbox hands it over, before its entry is deleted
        // (so a later entry that throws can't take it along), until read, one after another. A call another manager's
        // change overtook is said too: nothing of it was made, so the person makes it again.
        val told = { route: com.hushos.core.ChainRoute?, end: com.hushos.app.data.families.CallEnd -> if (gate.current(s)) sayEnd(summary, route, end, names) }
        // A removal confirmed earlier that stopped part way and went on now: said as it ended, unless it is still pending.
        // Anything a continued removal did (it landed, or found them gone or the family changed) is shown: the family read again.
        var continuedAny = false
        val continued = { removal: com.hushos.app.data.families.FamilyOutbox.Removal, end: com.hushos.app.data.families.RemovalEnd ->
            if (end !is com.hushos.app.data.families.RemovalEnd.Pending) continuedAny = true
            sayContinued(summary, s, removal, end)
        }
        // A handover the app stopped in the middle of, finished: said as the web's Make them the organizer says it, and the
        // family read again so its page shows who the organizer is now.
        // Any handover outcome (landed or refused) may have changed who holds billing part way.
        var handedOver = false
        val handed = { to: String, end: com.hushos.app.data.families.RoleEnd ->
            val who = names(to) ?: "They"
            handedOver = true
            if (gate.current(s)) when (end) {
                com.hushos.app.data.families.RoleEnd.Landed -> model.notice("$who is the organizer", untilRead = false)
                is com.hushos.app.data.families.RoleEnd.Refused -> model.notice("Couldn’t change that. ${end.words}", untilRead = true)
                else -> {}
            }
        }
        val resumed = gate.run(s) { s.owner.families.resumeOutbox(summary, names, told, handed, continued) } ?: return
        if (!gate.current(s)) return
        // One that landed shows the family as it is now. A removal is published by the sync (removedNow) and shown from
        // there; no answer stays kept and says nothing. A failure part way says why; what came before it was said already.
        val ends = resumed.getOrElse { error ->
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) { model.lostSession(); return }
            if (!FamilySync.unanswered(error)) model.notice(FamilyWords.error(error), untilRead = false)
            // Failed part way: what landed before the failure (a handover's billing) shows only once the family is read.
            handedOver = true
            emptyMap()
        }
        sayCleared(s)
        if (ends.values.any { it == com.hushos.app.data.families.CallEnd.Wiped }) return
        if (handedOver || continuedAny || ends.values.any { it == com.hushos.app.data.families.CallEnd.Landed || it == com.hushos.app.data.families.CallEnd.Stale }) refreshFamily(summary, session = s)
        runDue(summary, names, s)
        reloadManaged(groupId, s)
    }

    /*
     * What a kept call came to, said as the outbox hands it over: each refusal (all that's left of its call), and a call
     * another manager's change overtook (nothing of it was made, so the person makes it again).
     */
    private fun sayEnd(summary: GroupSummary, route: com.hushos.core.ChainRoute?, end: com.hushos.app.data.families.CallEnd, names: (String) -> String?) {
        // Taken over by a call kept from before, whose answer nobody heard.
        if (route is com.hushos.core.ChainRoute.Takeover && end == com.hushos.app.data.families.CallEnd.Landed)
            return model.notice(com.hushos.app.data.families.TakeoverWords.landed(summary.name), untilRead = false)
        com.hushos.app.data.families.KeptEnd.of("", route, end)?.notice(summary.name, names)?.let { model.notice(it, untilRead = true) }
    }

    /*
     * A continued removal's end as a notice, in the web's removal words; none for one still pending, or that found them
     * gone already (done before a process was killed, or by someone else).
     */
    private fun removalNotice(end: com.hushos.app.data.families.RemovalEnd, who: String, family: String, targetId: String): String? = when (end) {
        com.hushos.app.data.families.RemovalEnd.Removed -> com.hushos.app.data.families.removedWords(who, family)
        is com.hushos.app.data.families.RemovalEnd.Failed -> end.words
        is com.hushos.app.data.families.RemovalEnd.Held -> end.heldBy?.takeIf { !it.equals(targetId, ignoreCase = true) }?.let(::memberName)
            ?.let { "$it paused your changes in $family, so $who wasn’t removed. Ask $it, or try later." }
            ?: "Your changes in $family are paused, so $who wasn’t removed. Ask another manager, or try later."
        is com.hushos.app.data.families.RemovalEnd.EndsLapsed -> com.hushos.app.data.families.endsLapsedWords(who)
        else -> null
    }

    /* A removal that went on by itself, said as it ended. */
    private fun sayContinued(summary: GroupSummary, s: FamilySession, removal: com.hushos.app.data.families.FamilyOutbox.Removal, end: com.hushos.app.data.families.RemovalEnd) {
        if (gate.current(s)) removalNotice(end, removal.first, summary.name, removal.userId)?.let { model.notice(it, untilRead = true) }
    }

    /*
     * Documents landed rotations carried on empty (FamilySync.takeCleared), and what kept calls the staging gate sent first came
     * to (takeKeptEnds), each said until read.
     */
    private fun sayCleared(s: FamilySession) {
        if (!gate.current(s)) return
        for (family in list.orEmpty()) {
            // Each kept end stays on disk until its notice is closed: said once a session, again after a relaunch.
            for (end in s.owner.families.keptEnds(family.id)) {
                if (!saidEnds.add(family.id.lowercase() to end.outboxId)) continue
                val words = end.notice(family.name, ::memberName) ?: continue
                model.noticeUntilRead(words) {
                    model.familyScope.launch(Dispatchers.IO) {
                        // One that can't be dropped (storage full) stays, and is said again by the next session.
                        try { s.owner.families.dropKeptEnd(family.id, end.outboxId) } catch (_: Exception) {}
                    }
                }
            }
            s.owner.families.takeCleared(family.id).forEach { model.notice(it, untilRead = true) }
        }
    }

    /* The kept ends said in this session (family, outbox id): each is said once until its notice is closed and dropped. */
    private val saidEnds = java.util.Collections.synchronizedSet(HashSet<Pair<String, String>>())

    /*
     * The page of a family this account doesn't manage: a take-over kept as its stand-in goes out again, removals it kept as a
     * manager are let go of (letGoOfRemovals), and what the outbox kept to say is said. A manager demoted since still hears what
     * their calls came to. In the families' scope, as loadManaged is, and for its reason.
     */
    suspend fun loadUnmanaged(groupId: String, s: FamilySession) {
        val summary = list?.firstOrNull { it.id == groupId } ?: return sayCleared(s)
        model.familyScope.async {
            val told = { route: com.hushos.core.ChainRoute?, end: com.hushos.app.data.families.CallEnd -> if (gate.current(s)) sayEnd(summary, route, end, ::memberName) }
            val resumed = gate.run(s) { s.owner.families.resumeTakeover(summary, told) } ?: return@async
            val end = resumed.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@async }
                null
            }
            if (gate.run(s) { s.owner.families.letGoOfRemovals(summary) } == null) return@async
            sayCleared(s)
            // Who manages is the list's word: a manager's work (loadManaged) begins once it says so, never before.
            if (end != null && end !is com.hushos.app.data.families.CallEnd.Pending) readTakeoverAgain(groupId)
        }.await()
    }

    /* Families whose due work (the departed marked left, folders given new keys) runs on this phone now. */
    val dueRunning = mutableStateMapOf<String, Boolean>()
    /* By family, members whose account changed with no signed link from the keys the member list names: the page offers Continue. */
    val accountsChanged = mutableStateMapOf<String, Set<String>>()
    var lettingBackIn by mutableStateOf(false)
        private set

    /*
     * A member's standing for their row and for which check opens: while they wait for Continue, that their account changed,
     * whatever this phone's pin says of the keys they had.
     */
    fun standing(groupId: String, userId: String, read: com.hushos.app.data.families.MemberStanding?): com.hushos.app.data.families.MemberStanding? =
        if (accountsChanged[groupId]?.contains(userId.lowercase()) == true) com.hushos.app.data.families.MemberStanding.CHANGED else read

    /*
     * They match on the words of someone whose account changed (the web's backIn): they go back in as on Continue, over the
     * keys just checked (`pin`), when nobody else waits for it. With others, everyone waits for Continue.
     */
    fun checkedBack(groupId: String, person: com.hushos.app.data.families.FamilyMemberRef, pin: com.hushos.app.data.trust.ContactPin) {
        val me = model.currentVault?.api?.session?.userId?.lowercase()
        if (manages(groupId) && accountsChanged[groupId]?.minus(listOfNotNull(me).toSet()) == setOf(person.userId.lowercase())) letBackIn(groupId, listOf(person), pin)
    }

    /* Whom Continue is offered for, as the family's page shows them: before a change that waits for it says so. */
    private suspend fun offerContinue(groupId: String, s: FamilySession) {
        val waiting = gate.run(s) { s.owner.families.accountsChanged(groupId) }?.getOrNull().orEmpty()
        if (!gate.current(s)) return
        if (waiting.isEmpty()) accountsChanged.remove(groupId) else accountsChanged[groupId] = waiting
    }

    /* Continue on "Sam’s account changed" (the web's ChangedMembers): all of them in one change (letBackIn). */
    fun letBackIn(groupId: String, people: List<com.hushos.app.data.families.FamilyMemberRef>, checked: com.hushos.app.data.trust.ContactPin? = null) {
        val summary = list?.firstOrNull { it.id == groupId } ?: return
        if (lettingBackIn || people.isEmpty()) return
        val s = begin() ?: return
        lettingBackIn = true
        model.familyScope.launch {
            try {
                val result = gate.run(s) { s.owner.families.letBackIn(summary, people, ::memberName, checked) { if (gate.current(s)) model.trustMoved() } } ?: return@launch
                sayCleared(s)
                val end = result.getOrElse { error ->
                    error.rethrowIfCancelled()
                    if (error is NotAuthenticated) { model.lostSession(); return@launch }
                    model.notice(FamilyWords.error(error), untilRead = true)
                    return@launch
                }
                offerContinue(groupId, s)
                if (end == com.hushos.app.data.families.LetBackIn.Wiped) return@launch refreshFamilies(force = true, session = s)
                if (end !is com.hushos.app.data.families.LetBackIn.Said) {
                    refreshFamily(summary, session = s)
                    loadMembers(groupId, s)
                }
                // Each of those waits: names and words are only for the session that pressed it.
                if (!gate.current(s)) return@launch
                when (end) {
                    is com.hushos.app.data.families.LetBackIn.Landed ->
                        model.notice(letBackInWords(people - end.left.toSet(), end.lostRole, end.left), untilRead = false)
                    is com.hushos.app.data.families.LetBackIn.Said -> model.notice(end.words, untilRead = true)
                    // Their keys changed again since the check: the page's Continue says so.
                    com.hushos.app.data.families.LetBackIn.OtherKeys -> {}
                    else -> model.notice(LET_BACK_IN_UNCONFIRMED, untilRead = false)
                }
            } finally {
                if (gate.current(s)) lettingBackIn = false
            }
        }
    }

    /* When a family's due work last landed something here or was refused, and the refusals its checks said already (finishDue). */
    private val dueSettled = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private val dueSaid = java.util.Collections.synchronizedSet(HashSet<Pair<String, String>>())

    /*
     * What route 3 says is due, done by this manager's phone after the outbox (the web's runDue): the departed marked left,
     * members' new keys taken in, folders owed new keys given them, a previous top-folder key repaired. Refusals are said; the family and its members
     * are read again once anything landed, so the page's left-due notice goes.
     */
    private suspend fun runDue(summary: GroupSummary, names: (String) -> String?, s: FamilySession, sayAgain: Boolean = true) {
        if (dueRunning[summary.id] == true) return
        dueRunning[summary.id] = true
        val done = try {
            gate.run(s) { s.owner.families.runDue(summary, names) { removal, end -> sayContinued(summary, s, removal, end) } } ?: return
        } finally {
            dueRunning.remove(summary.id)
        }
        if (!gate.current(s)) return
        // What landed before a failure (a document cleared by a departure marked left) is said first.
        sayCleared(s)
        val did = done.getOrElse { error ->
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) { model.lostSession(); return }
            if (!FamilySync.unanswered(error)) model.notice(FamilyWords.error(error), untilRead = false)
            return
        }
        did.said.distinct().forEach { if (dueSaid.add(summary.id to it) || sayAgain) model.notice(it, untilRead = true) }
        sayCleared(s)
        val landed = did.markedLeft || did.tookKeys || did.removed || did.largerKey || did.rotated > 0
        offerContinue(summary.id, s)
        if (landed || did.refused || did.said.isNotEmpty() || summary.id in accountsChanged) dueSettled[summary.id] = now()
        if (landed) refreshFamily(summary, session = s)
        loadMembers(summary.id, s)
    }

    /*
     * After a check of a family this account manages, whatever is on screen: what route 3 says is due is done (runDue), so
     * someone's leaving is finished without a manager opening the family's page. A refusal is said once a session; just
     * done or refused, a server still saying so waits for a later check, never key change after key change.
     */
    private suspend fun finishDue(summary: GroupSummary, s: FamilySession) {
        if (!gate.current(s) || !manages(summary.id) || dueRunning[summary.id] == true) return
        if (dueSettled[summary.id]?.let { now() - it < DUE_AGAIN_MS } == true) return
        val detail = gate.run(s) { s.owner.families.members(summary.id) }?.getOrNull() ?: return
        val due = detail.due ?: return
        // Not the keys of someone a removal kept here is about: that goes on when the family is opened.
        val newKeys = gate.run(s) { s.owner.families.newKeysDue(summary.id, due) }?.getOrNull().orEmpty()
        if (!gate.current(s)) return
        offerContinue(summary.id, s)
        // Somebody's keys the list doesn't name yet go first: theirs come with the rest, or wait for Continue.
        val largerKey = due.foldIn.isEmpty() && viewOf(summary.id)?.let { view -> gate.run(s) { s.owner.families.largerKeyDue(view) }?.getOrNull() } == true
        if (!gate.current(s) || (due.markLeft.isEmpty() && due.keyChanges.isEmpty() && newKeys.isEmpty() && !largerKey)) return
        details[summary.id] = detail
        noteStopKeys(summary.id, s)
        runDue(summary, ::memberName, s, sayAgain = false)
    }

    /*
     * Pull to refresh on a family page: the families checked again, then a manager's lists read again, since someone
     * accepting an invitation changes who waits but not the member list.
     */
    suspend fun refreshPage(groupId: String) {
        val s = begin() ?: return
        refreshFamilies(force = true, session = s)
        if (gate.current(s) && manages(groupId)) loadManaged(groupId, s)
    }

    /*
     * Who waits and the open invitations, read again. A read that fails keeps the rows last read (as the web's queries
     * do) and says why above them, with Try again; a lost session goes where every other one does.
     */
    private suspend fun reloadManaged(groupId: String, s: FamilySession) {
        val load = supersedeLoads(groupId)
        val read = beginWaitingRead()
        val pending = gate.run(s) { s.owner.families.pending(groupId) } ?: return
        val open = gate.run(s) { s.owner.families.invitations(groupId) } ?: return
        // Superseded (a later load, or an invite, a cancel, a turn-down or a Let them in begun since): its answer may
        // predate that change, and never overwrites what came after it.
        if (!gate.current(s) || managedLoads[groupId.lowercase()] != load) return
        val failures = listOfNotNull(pending.exceptionOrNull(), open.exceptionOrNull())
        failures.forEach { it.rethrowIfCancelled() }
        // A lost session from either read first, whatever the other's failure was.
        if (failures.any { it is NotAuthenticated }) { model.lostSession(); return }
        pending.onSuccess { if (waitingLands(groupId, read)) waiting[groupId] = it; answerOpening(groupId, waiting[groupId] ?: it) }
        open.onSuccess { invitations[groupId] = it }
        val failed = failures.firstOrNull()
        if (failed == null) managedErrors.remove(groupId) else managedErrors[groupId] = FamilyWords.error(failed)
    }

    /*
     * Who waits, read for the count in Files: a load of the lists, or a change to them, begun since is newer and wins, and
     * a failure says nothing (the page that shows who they are reads them itself, and says why when it can't).
     */
    suspend fun countWaiting(groupId: String) {
        val s = begin() ?: return
        val since = managedLoads[groupId.lowercase()]
        val read = beginWaitingRead()
        val people = gate.run(s) { s.owner.families.pending(groupId) } ?: return
        if (!gate.current(s)) return
        people.exceptionOrNull()?.let { error ->
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) model.lostSession()
        }
        if (managedLoads[groupId.lowercase()] == since) people.onSuccess { if (waitingLands(groupId, read)) waiting[groupId] = it }
    }

    /* Who waits is read by the lists' loads and for the count in Files: of two reads, the one begun later is kept, whichever lands last. */
    private val waitingReads = java.util.concurrent.atomic.AtomicLong()
    private val waitingLanded = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private fun beginWaitingRead(): Long = waitingReads.incrementAndGet()

    /* Whether this read's answer is kept: not once a read begun after it landed. */
    private fun waitingLands(groupId: String, read: Long): Boolean = waitingLanded.merge(groupId.lowercase(), read, ::maxOf) == read

    /* How many people wait for this person to let them in: a manager's only, and never someone already in another family. */
    fun waitingIn(groupId: String): Int = if (manages(groupId)) waiting[groupId].orEmpty().count { !it.inFamily } else 0

    /* Each family's latest manager-list load or change, by number: an answer from an earlier one is dropped. */
    private val managedLoads = java.util.concurrent.ConcurrentHashMap<String, Long>()

    /* A new load or change of the family's lists begins: every load begun before it is superseded. */
    private fun supersedeLoads(groupId: String): Long = managedLoads.merge(groupId.lowercase(), 1L, Long::plus)!!

    /* Why a manager's lists last failed to load, by family: said on the page until a read succeeds. */
    val managedErrors = mutableStateMapOf<String, String>()

    /*
     * Let them in (6.8), once asked (confirmLetIn), in the families' scope (the row may be redrawn meanwhile). What it came to is said on
     * the row, or as a notice; an account that changed opens the changed-account notice first.
     */
    fun letIn(groupId: String, person: com.hushos.app.data.families.PendingPerson, dropKept: Boolean = false, shown: List<com.hushos.core.GroupRole>? = null) {
        val key = rowKey(groupId, person.userId)
        if (waitingRows[key]?.busy != null) return
        val summary = list?.firstOrNull { it.id == groupId } ?: return
        val s = begin() ?: return
        supersedeLoads(groupId)
        waitingRows[key] = WaitingRow(busy = "send")
        val first = com.hushos.app.data.trust.firstNameOf(person.name)
        model.familyScope.launch {
            val result = gate.run(s) {
                if (dropKept) s.owner.families.dropKeptAdmission(groupId, person.userId)
                s.owner.families.letIn(summary, person, shown)
            } ?: return@launch
            if (!gate.current(s)) return@launch
            sayCleared(s)
            val outcome = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                waitingRows[key] = WaitingRow(error = FamilyWords.error(error))
                return@launch
            }
            waitingRows[key] = WaitingRow()
            when (outcome) {
                com.hushos.app.data.families.LetIn.Landed -> {
                    reloadManaged(groupId, s)
                    refreshFamily(summary, session = s)
                    if (!gate.current(s)) return@launch
                    // Whether they manage it, as the member list this phone accepted after the admission says.
                    val manages = (states[groupId] as? FamilyState.Accepted)?.view?.members
                        ?.any { it.userId.equals(person.userId, ignoreCase = true) && "members" in it.roles } == true
                    model.notice(letInWords(first, summary.name, manages), untilRead = false)
                }
                // Kept, and why it hasn't gone yet (no answer, a rate limit, grants still owed), never a promise.
                is com.hushos.app.data.families.LetIn.Pending -> model.notice("Saved on this device. ${outcome.reason}", untilRead = false)
                is com.hushos.app.data.families.LetIn.Refused -> waitingRows[key] = WaitingRow(error = outcome.words)
                is com.hushos.app.data.families.LetIn.Changed -> model.accountChangedFor(outcome.change)
                com.hushos.app.data.families.LetIn.KeptOther -> waitingRows[key] = WaitingRow(keptOther = true, shown = shown)
                com.hushos.app.data.families.LetIn.Wiped -> refreshFamilies(force = true, session = s)
            }
        }
    }

    /* Drop it and let them in: the kept one for their old keys goes, and they are let in with what the dialog showed, or not at all. */
    fun dropAndLetIn(groupId: String, person: com.hushos.app.data.families.PendingPerson) =
        letIn(groupId, person, dropKept = true, shown = waitingRow(groupId, person.userId).shown)

    /* A role change confirming, and the row whose change is under way. */
    var roleAsk by mutableStateOf<RoleAsk?>(null)
        private set
    var roleBusy by mutableStateOf<String?>(null)
        private set

    /*
     * A role change from a member's row, confirmed once (RoleConfirm). No role waits for a check of their words (the manager
     * rule was dropped 2026-12-01): Check it's {first} stays optional, in the member's menu.
     */
    fun askRole(ask: RoleAsk) {
        if (roleBusy != null) return
        roleAsk = ask
    }

    fun dismissRole() { roleAsk = null }

    /* Finish handing over to {first} (a handover whose last step didn't land): the step the person already asked for. */
    fun finishHandingOver(groupId: String, member: com.hushos.app.data.families.FamilyMemberRef) {
        if (roleBusy != null) return
        roleAsk = RoleAsk(groupId, member, RoleKind.FINISH)
        confirmRole()
    }

    /* A stand-in let go of, in one tap: it takes nothing from anybody. */
    fun stopStandIn(groupId: String, member: com.hushos.app.data.families.FamilyMemberRef) {
        if (roleBusy != null) return
        roleAsk = RoleAsk(groupId, member, RoleKind.NO_STAND_IN)
        confirmRole()
    }

    /* Whether the server lets a family name a stand-in, asked each time a manager or the stand-in opens the family's page; no answer leaves what was known. */
    var standInsOffered by mutableStateOf(false)
        private set

    suspend fun noteStandIns(session: FamilySession) {
        val offered = gate.run(session) { session.owner.families.standInsOffered() }?.getOrNull() ?: return
        if (gate.current(session)) standInsOffered = offered
    }

    /* A member's first name as route 3 or route 16 last named them, for a sentence about them. */
    internal fun memberName(userId: String): String? =
        (details.values.flatMap { it.members }.firstOrNull { it.userId.equals(userId, ignoreCase = true) }?.name
            ?: waiting.values.flatten().firstOrNull { it.userId.equals(userId, ignoreCase = true) }?.name)?.let { com.hushos.core.shownName(it) }?.let { com.hushos.app.data.trust.firstNameOf(it) }

    /* Whether the menu offers it, for the take-over the page shows: the same answer as the app's own stop goes by (Here). */
    private suspend fun noteStopKeys(groupId: String, s: FamilySession) {
        val shownAs = shownRevision[groupId]
        val keys = if (details[groupId]?.takeover == null) null else gate.run(s) { s.owner.families.ownKeys(groupId) }?.getOrNull()
        // A later check of the family says it for itself.
        if (!gate.current(s) || shownRevision[groupId] != shownAs) return
        if (keys == null) stopKeys.remove(groupId) else stopKeys[groupId] = keys
    }

    /* A stand-in's takeover ended by hand, in one tap: it takes nothing from anybody. The family is read again whatever came of it. */
    fun stopTakeover(groupId: String, member: com.hushos.app.data.families.FamilyMemberRef) {
        if (roleBusy != null) return
        val s = begin() ?: return
        roleBusy = rowKey(groupId, member.userId)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.stopTakeover(groupId) }
            if (result == null || !gate.current(s)) return@launch
            roleBusy = null
            result.onSuccess { stopped ->
                // One's own, taken back: the row says so.
                if (stopped && !member.userId.equals(s.owner.api.session.userId, ignoreCase = true)) model.notice("${com.hushos.app.data.trust.firstNameOf(member.name)}’s takeover was stopped", untilRead = false)
            }.onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                model.notice("Couldn’t stop that. ${FamilyWords.error(error)}", untilRead = false)
            }
            readTakeoverAgain(groupId)
        }
    }

    /* The stand-in takes the family over, in one tap: they asked for it 30 days ago. */
    fun takeOver(groupId: String) {
        if (roleBusy != null) return
        val summary = list?.firstOrNull { it.id == groupId } ?: return
        val s = begin() ?: return
        roleBusy = rowKey(groupId, s.owner.api.session.userId)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.takeOver(summary) }
            if (result == null || !gate.current(s)) return@launch
            roleBusy = null
            sayCleared(s)
            val outcome = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                com.hushos.app.data.families.RoleEnd.Refused("Couldn’t take over. ${FamilyWords.error(error)}")
            }
            when (outcome) {
                com.hushos.app.data.families.RoleEnd.Landed -> com.hushos.app.data.families.TakeoverWords.landed(summary.name)
                is com.hushos.app.data.families.RoleEnd.Pending -> "Saved on this device. ${outcome.reason}"
                is com.hushos.app.data.families.RoleEnd.Refused -> outcome.words
                is com.hushos.app.data.families.RoleEnd.Waiting -> outcome.words
                com.hushos.app.data.families.RoleEnd.Wiped -> null
            }?.let { model.notice(it, untilRead = false) }
            if (outcome == com.hushos.app.data.families.RoleEnd.Wiped) refreshFamilies(force = true, session = s) else readTakeoverAgain(groupId)
        }
    }

    /* Asked for, once the question was answered: who manages the family is told, and the page shows from when it can be taken over. */
    private fun askTakeover(ask: RoleAsk, summary: GroupSummary, s: FamilySession) {
        roleBusy = rowKey(ask.groupId, ask.member.userId)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.askTakeover(summary) }
            if (result == null || !gate.current(s)) return@launch
            roleBusy = null
            result.onSuccess { refused -> refused?.let { model.notice(it, untilRead = false) } }.onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                model.notice("Couldn’t ask. ${FamilyWords.error(error)}", untilRead = false)
            }
            readTakeoverAgain(ask.groupId)
        }
    }

    /* The confirmed change, in the families' scope: said once it lands, kept here when no answer came. */
    fun confirmRole() {
        val ask = roleAsk ?: return
        roleAsk = null
        val summary = list?.firstOrNull { it.id == ask.groupId } ?: return
        val s = begin() ?: return
        if (ask.kind == RoleKind.ASK_TAKEOVER) return askTakeover(ask, summary, s)
        supersedeLoads(ask.groupId)
        val who = com.hushos.app.data.trust.firstNameOf(ask.member.name)
        roleBusy = rowKey(ask.groupId, ask.member.userId)
        model.familyScope.launch {
            val result = gate.run(s) {
                val sync = s.owner.families
                when (ask.kind) {
                    RoleKind.MANAGE -> sync.changeRole(summary, ask.member.userId, who, com.hushos.core.MembersRole.GRANT)
                    RoleKind.STOP -> sync.changeRole(summary, ask.member.userId, who, com.hushos.core.MembersRole.TAKE)
                    RoleKind.ORGANIZER -> sync.handOver(summary, ask.member.userId, who, ::memberName)
                    RoleKind.FINISH -> sync.finishHandingOver(summary, ask.member.userId, who, ::memberName)
                    RoleKind.STAND_IN -> sync.changeStandIn(summary, StandInChange.Name(ask.member.userId, ask.replaces?.userId), ::memberName)
                    RoleKind.NO_STAND_IN -> sync.changeStandIn(summary, StandInChange.Stop(ask.member.userId), ::memberName)
                    RoleKind.ASK_TAKEOVER -> error("Asked for above.")
                }
            }
            offerContinue(summary.id, s)
            // An ended session's answer touches nothing: the next session's own change may be under way.
            if (result == null || !gate.current(s)) return@launch
            roleBusy = null
            sayCleared(s)
            val outcome = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                model.notice("Couldn’t change that. ${FamilyWords.error(error)}", untilRead = false)
                // Part of it may have landed (billing given before the step down failed): the page shows the family as it is.
                refreshFamily(summary, session = s)
                return@launch
            }
            // Anything short of a landing may have changed the family part way (a handover's billing given, its last step
            // refused or kept): read again, so Finish handing over shows at once.
            if (outcome is com.hushos.app.data.families.RoleEnd.Refused || outcome is com.hushos.app.data.families.RoleEnd.Pending) refreshFamily(summary, session = s)
            when (outcome) {
                com.hushos.app.data.families.RoleEnd.Landed -> {
                    model.notice(when (ask.kind) {
                        RoleKind.MANAGE -> "$who can manage the family"
                        RoleKind.STOP -> "$who no longer manages the family"
                        RoleKind.ORGANIZER, RoleKind.FINISH -> "$who is the organizer"
                        RoleKind.STAND_IN -> "$who is the stand-in"
                        RoleKind.NO_STAND_IN -> "$who is no longer the stand-in"
                        RoleKind.ASK_TAKEOVER -> error("Asked for above.")
                    }, untilRead = false)
                    refreshFamily(summary, session = s)
                }
                is com.hushos.app.data.families.RoleEnd.Pending -> model.notice("Saved on this device. ${outcome.reason}", untilRead = false)
                is com.hushos.app.data.families.RoleEnd.Refused -> model.notice("Couldn’t change that. ${outcome.words}", untilRead = false)
                is com.hushos.app.data.families.RoleEnd.Waiting -> model.notice("Couldn’t change that. ${outcome.words}", untilRead = false)
                com.hushos.app.data.families.RoleEnd.Wiped -> refreshFamilies(force = true, session = s)
            }
        }
    }

    /* Remove from family's sheet, if one is open, and Delete family folder's confirmation. */
    var removal by mutableStateOf<RemovalSheet?>(null)
        private set
    var deletingFolder by mutableStateOf<FolderAsk?>(null)
        private set

    /* Remove from family from a member's row: asked once first. */
    fun askRemove(groupId: String, member: com.hushos.app.data.families.FamilyMemberRef, confirmed: com.hushos.app.data.families.FamilyMember) {
        if (removal?.phase is RemovalPhase.Running) return
        removal = RemovalSheet(groupId, member, confirmed, RemovalPhase.Confirm)
    }

    /* Try again after one that failed: part of it may have been made, so it's confirmed once more, over their entry as it is now. */
    fun askRemoveAgain() {
        val sheet = removal ?: return
        val now = viewOf(sheet.groupId)?.members?.firstOrNull { it.userId.equals(sheet.member.userId, ignoreCase = true) }
        askRemove(sheet.groupId, sheet.member, now ?: sheet.confirmed)
    }

    /* Closed, never while the removal runs (it goes on in the families' scope regardless). */
    fun dismissRemove() { if (removal?.phase !is RemovalPhase.Running) removal = null }

    /*
     * The removal, in the families' scope: each step shown as it starts; a lapsed plan it would end is asked about first;
     * whatever it came to stays on the sheet. `demote` stops them managing the family first (the way out of their hold).
     */
    fun runRemove(demote: Boolean, endsLapsed: List<String> = emptyList(), carried: com.hushos.app.data.families.FamilyOutbox.Removal? = null) {
        val sheet = removal ?: return
        if (sheet.phase is RemovalPhase.Running) return
        val summary = list?.firstOrNull { it.id == sheet.groupId } ?: return
        val s = begin() ?: return
        val who = com.hushos.app.data.trust.firstNameOf(sheet.member.name)
        var finished = false
        fun shown(phase: RemovalPhase) { if (removal?.groupId == sheet.groupId && removal?.member?.userId == sheet.member.userId) removal = sheet.copy(phase = phase) }
        shown(RemovalPhase.Running(if (demote) com.hushos.app.data.families.RemovalStep.DEMOTE else com.hushos.app.data.families.RemovalStep.HOLD, demote, false))
        supersedeLoads(sheet.groupId)
        model.familyScope.launch {
            val result = gate.run(s) {
                s.owner.families.removeMember(summary, sheet.member.userId, who, sheet.confirmed, demote, endsLapsed, ::memberName, carried) { step ->
                    if (step == com.hushos.app.data.families.RemovalStep.FINISH) finished = true
                    // Only while it still runs: a step that arrives after the outcome never covers it.
                    val now = finished
                    model.familyScope.launch { if (gate.current(s) && removal?.phase is RemovalPhase.Running) shown(RemovalPhase.Running(step, demote, now)) }
                }
            } ?: return@launch
            offerContinue(summary.id, s)
            if (!gate.current(s)) return@launch
            val end = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { removal = null; model.lostSession(); return@launch }
                shown(RemovalPhase.Error(FamilyWords.error(error)))
                refreshFamily(summary, session = s)
                return@launch
            }
            when (end) {
                is com.hushos.app.data.families.RemovalEnd.EndsLapsed ->
                    shown(RemovalPhase.ConfirmPlan(com.hushos.app.data.families.FamilyLapsedPlan.endsWhenRemoved(summary.name, end.plans, who), end.plans.map { it.id }, demote, end.carried))
                else -> {
                    shown(RemovalPhase.Done(end, demote, finished))
                    sayCleared(s)
                }
            }
            if (end == com.hushos.app.data.families.RemovalEnd.Wiped) refreshFamilies(force = true, session = s)
            else {
                refreshFamily(summary, session = s)
                loadMembers(summary.id, s)
            }
        }
    }

    /* Delete family folder from a folder's row: asked once first. */
    fun askDeleteFolder(groupId: String, workspaceId: String, name: String) {
        if (deletingFolder?.busy == true) return
        deletingFolder = FolderAsk(groupId, workspaceId, name)
    }

    fun dismissDeleteFolder() { if (deletingFolder?.busy != true) deletingFolder = null }

    /*
     * The deletion, in the families' scope: said once it lands, its refusal kept on the dialog, kept here when no answer came.
     * `waiting`: what the dialog said waits in it, sent through links.
     */
    fun confirmDeleteFolder(waiting: List<com.hushos.core.WaitingTold> = emptyList()) {
        val ask = deletingFolder ?: return
        if (ask.busy) return
        val summary = list?.firstOrNull { it.id == ask.groupId } ?: return
        val s = begin() ?: return
        deletingFolder = ask.copy(busy = true, error = null)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.deleteFolder(summary, ask.workspaceId, waiting) } ?: return@launch
            offerContinue(summary.id, s)
            if (!gate.current(s)) return@launch
            sayCleared(s)
            val end = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { deletingFolder = null; model.lostSession(); return@launch }
                deletingFolder = ask.copy(busy = false, error = FamilyWords.error(error))
                return@launch
            }
            when (end) {
                com.hushos.app.data.families.FolderEnd.Landed -> {
                    deletingFolder = null
                    model.notice("“${ask.name}” is deleted", untilRead = false)
                    refreshFamily(summary, session = s)
                }
                is com.hushos.app.data.families.FolderEnd.Pending -> { deletingFolder = null; model.notice("Saved on this device. ${end.words}", untilRead = false) }
                is com.hushos.app.data.families.FolderEnd.Refused -> deletingFolder = end.waiting?.let { ask.copy(busy = false, again = com.hushos.app.ui.sharing.AskedAgain(it, waiting)) }
                    ?: ask.copy(busy = false, error = end.words)
                com.hushos.app.data.families.FolderEnd.Wiped -> { deletingFolder = null; refreshFamilies(force = true, session = s) }
            }
        }
    }

    /* Rename family, for a manager: the dialog's state, as Rename on a folder's row is. */
    var renamingFamily by mutableStateOf<FamilyRenameAsk?>(null)
        private set

    fun askRenameFamily(groupId: String, name: String) { if (renamingFamily?.busy != true) renamingFamily = FamilyRenameAsk(groupId, name) }
    fun dismissRenameFamily() { if (renamingFamily?.busy != true) renamingFamily = null }
    fun typeRenameFamily(name: String) { renamingFamily = renamingFamily?.takeIf { !it.busy }?.copy(name = name, error = null) ?: renamingFamily }

    /*
     * The family renamed (route 4), in the families' scope: the server lets only those who manage it, and refuses an empty
     * or overlong name in its own words, kept on the dialog. The families are read again so every place shows the new name.
     */
    fun confirmRenameFamily() {
        val ask = renamingFamily ?: return
        val name = ask.name.trim()
        if (ask.busy || name.isEmpty() || name == ask.was) return
        val s = begin() ?: return
        renamingFamily = ask.copy(busy = true, error = null)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.renameFamily(ask.groupId, name) } ?: return@launch
            if (!gate.current(s)) return@launch
            result.onSuccess {
                renamingFamily = null
                model.notice("Renamed to $name", untilRead = false)
                refreshFamilies(force = true, session = s)
            }.onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { renamingFamily = null; model.lostSession(); return@launch }
                renamingFamily = ask.copy(busy = false, error = FamilyWords.error(error))
            }
        }
    }

    /* Rename on a family folder's row, for a manager: the dialog's state, as New family folder's is. */
    var renamingFolder by mutableStateOf<FolderRenameAsk?>(null)
        private set

    fun askRenameFolder(groupId: String, workspaceId: String, rootId: String, name: String) { if (renamingFolder?.busy != true) renamingFolder = FolderRenameAsk(groupId, workspaceId, rootId, name) }
    fun dismissRenameFolder() { if (renamingFolder?.busy != true) renamingFolder = null }
    fun typeRenameFolder(name: String) { renamingFolder = renamingFolder?.takeIf { !it.busy }?.copy(name = name, error = null) ?: renamingFolder }

    /*
     * The folder renamed, in the families' scope: its top folder's record sealed again through the vault, judged by the
     * family's member list as any record in it; the server lets only those who manage the family do it. The family is read
     * again so the row shows the new name; a refusal stays on the dialog.
     */
    fun confirmRenameFolder() {
        val ask = renamingFolder ?: return
        if (ask.busy || ask.name.isBlank() || ask.name.trim() == ask.was) return
        val name = runCatching { com.hushos.app.data.drive.typedName(ask.name.trim()) }.getOrElse { error ->
            renamingFolder = ask.copy(error = FamilyWords.error(error))
            return
        }
        val summary = list?.firstOrNull { it.id == ask.groupId } ?: return
        // Still theirs to change, as the family was last accepted here (never the read-only page of a sync with no answer).
        if (!manages(ask.groupId) || !writable(ask.workspaceId)) {
            renamingFolder = ask.copy(error = "This folder can’t be changed here now.")
            return
        }
        val s = begin() ?: return
        renamingFolder = ask.copy(busy = true, error = null)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.rename(ask.rootId, name) } ?: return@launch
            if (!gate.current(s)) return@launch
            result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { renamingFolder = null; model.lostSession(); return@launch }
                renamingFolder = ask.copy(busy = false, error = FamilyWords.error(error))
                return@launch
            }
            renamingFolder = null
            model.notice("Renamed to $name", untilRead = false)
            refreshFamily(summary, session = s)
        }
    }

    /* New family folder, for a manager: the dialog's state, in the model as Delete family folder's is. */
    var creatingFolder by mutableStateOf<NewFolderAsk?>(null)
        private set

    fun askNewFolder(groupId: String) { if (creatingFolder?.busy != true) creatingFolder = NewFolderAsk(groupId) }
    fun dismissNewFolder() { if (creatingFolder?.busy != true) creatingFolder = null }
    /* The name as typed (never while it is made), clearing the last refusal. */
    fun typeNewFolder(name: String) { creatingFolder = creatingFolder?.takeIf { !it.busy }?.copy(name = name, error = null) ?: creatingFolder }

    /* The folder made, in the families' scope: said once it lands, its refusal kept on the dialog, kept here when no answer came. */
    fun confirmNewFolder() {
        val ask = creatingFolder ?: return
        if (ask.busy || ask.name.isBlank()) return
        val name = runCatching { com.hushos.app.data.drive.typedName(ask.name.trim()) }.getOrElse { error ->
            creatingFolder = ask.copy(error = FamilyWords.error(error))
            return
        }
        val summary = list?.firstOrNull { it.id == ask.groupId } ?: return
        val s = begin() ?: return
        creatingFolder = ask.copy(busy = true, error = null)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.createFolder(summary, name) } ?: return@launch
            offerContinue(summary.id, s)
            if (!gate.current(s)) return@launch
            // What earlier kept calls the gate sent first came to, before this one's own words.
            sayCleared(s)
            val end = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { creatingFolder = null; model.lostSession(); return@launch }
                creatingFolder = ask.copy(busy = false, error = FamilyWords.error(error))
                return@launch
            }
            when (end) {
                com.hushos.app.data.families.FolderEnd.Landed -> {
                    creatingFolder = null
                    model.notice("“$name” is ready.", untilRead = false)
                    refreshFamily(summary, session = s)
                }
                // Kept and sent again by itself: never "retry", which would make a second folder.
                is com.hushos.app.data.families.FolderEnd.Pending -> {
                    creatingFolder = null
                    model.notice("“$name” is saved here, and HushOS sends it by itself.", untilRead = false)
                }
                is com.hushos.app.data.families.FolderEnd.Refused -> creatingFolder = ask.copy(busy = false, error = end.words)
                com.hushos.app.data.families.FolderEnd.Wiped -> { creatingFolder = null; refreshFamilies(force = true, session = s) }
            }
        }
    }

    /* Not now (route 26), once confirmed: they need a new invitation to join. */
    fun turnDown(groupId: String, person: com.hushos.app.data.families.PendingPerson) {
        turningDown = null
        val key = rowKey(groupId, person.userId)
        val family = name(groupId)
        val s = begin() ?: return
        supersedeLoads(groupId)
        waitingRows[key] = WaitingRow(busy = "decline")
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.turnDown(groupId, person.userId) } ?: return@launch
            if (!gate.current(s)) return@launch
            result.onSuccess {
                waitingRows.remove(key)
                model.notice("${com.hushos.app.data.trust.firstNameOf(person.name)} won’t join $family. You can invite them again.", untilRead = false)
                reloadManaged(groupId, s)
            }.onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { waitingRows.remove(key); model.lostSession(); return@launch }
                waitingRows[key] = WaitingRow(error = FamilyWords.error(error))
            }
        }
    }

    fun askTurnDown(groupId: String, person: com.hushos.app.data.families.PendingPerson) { turningDown = groupId to person }
    fun askCancel(groupId: String, invitation: com.hushos.app.data.families.OpenInvitation) { cancelling = groupId to invitation }

    /* Cancel invitation (route 13), once confirmed. */
    fun cancelInvitation(groupId: String, invitation: com.hushos.app.data.families.OpenInvitation) {
        cancelling = null
        val s = begin() ?: return
        supersedeLoads(groupId)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.cancelInvitation(groupId, invitation.id) } ?: return@launch
            if (!gate.current(s)) return@launch
            result.onSuccess { model.notice(invitation.email?.let { "Invitation to $it cancelled" } ?: "Invitation cancelled", untilRead = false) }
                .onFailure { error ->
                    error.rethrowIfCancelled()
                    if (error is NotAuthenticated) { model.lostSession(); return@launch }
                    model.notice("Couldn’t cancel it. ${FamilyWords.error(error)}", untilRead = false)
                }
            reloadManaged(groupId, s)
        }
    }

    /* Let them in's dialog on screen (asked once per press), and a tapped notice's ask waiting for its family's list. */
    var lettingIn by mutableStateOf<LetInAsk?>(null)
        private set
    var letInOpening by mutableStateOf<LetInOpening?>(null)
        private set

    /*
     * Let them in on a waiting person's row: the dialog, once this phone has checked what their invitation gives. A check
     * that fails (the inviter's keys not read, no answer) says so calmly with Try again, and Let them in waits for a check
     * that answers: the dialog never guesses what they'll get. A lost session goes where every other one does.
     */
    fun askLetIn(groupId: String, person: com.hushos.app.data.families.PendingPerson) {
        if (person.inFamily || waitingRows[rowKey(groupId, person.userId)]?.busy != null) return
        checkLetIn(LetInAsk(groupId, person))
    }

    /* Try again, after a check of the invitation that failed. */
    fun retryLetIn() {
        val ask = lettingIn?.takeIf { it.failed } ?: return
        // The dialog stays up, its line and Try again with it, until this check answers.
        checkLetIn(LetInAsk(ask.groupId, ask.person, failed = true))
    }

    private val letInChecks = java.util.concurrent.atomic.AtomicLong()

    private fun checkLetIn(given: LetInAsk) {
        val s = begin() ?: return
        val ask = given.copy(check = letInChecks.incrementAndGet())
        lettingIn = ask
        model.familyScope.launch {
            val roles = gate.run(s) { s.owner.families.invitedRoles(ask.groupId, ask.person) } ?: return@launch
            if (!gate.current(s)) return@launch
            val error = roles.exceptionOrNull()
            error?.rethrowIfCancelled()
            if (error is NotAuthenticated) { lettingIn = null; model.lostSession(); return@launch }
            // Closed, or another person's asked for, meanwhile: left as it is.
            if (lettingIn != ask) return@launch
            lettingIn = roles.fold({ ask.copy(roles = it, failed = false) }, { ask.copy(failed = true) })
        }
    }

    fun dismissLetIn() { lettingIn = null }

    /* Let them in, from the dialog: no second question. Held back until the invitation's check answered. */
    fun confirmLetIn() {
        val ask = lettingIn?.takeIf { it.roles != null } ?: return
        lettingIn = null
        letIn(ask.groupId, ask.person, shown = ask.roles)
    }

    /*
     * A tapped "waiting to join" notice: Let them in opens for whoever it names once the family's waiting list is read (the
     * page asks for it when it opens; one on screen already reads it again here). Each notice starts afresh: what an earlier
     * one asked for or opened goes with it, so it never answers for another person, or later.
     */
    fun openLetIn(groupId: String, waiting: String?) {
        letInOpening = null
        lettingIn = null
        // Never for a family this account isn't in (as route 2 lists it): nothing kept to open later.
        if (!noticeLanding(list, groupId).letIn) return
        letInOpening = LetInOpening(groupId.lowercase(), waiting?.lowercase())
        if (!manages(groupId)) return
        val s = begin() ?: return
        model.familyScope.launch { loadManaged(groupId, s) }
    }

    /* The family's page was left, or found this account doesn't manage it: a notice's ask for it is let go of, never opened later. */
    fun dropOpening(groupId: String) { if (letInOpening?.groupId == groupId.lowercase()) letInOpening = null }

    /* The waiting list just read answers a notice's ask once: their Let them in, or (gone meanwhile) the page as it is. */
    private fun answerOpening(groupId: String, people: List<com.hushos.app.data.families.PendingPerson>) {
        val opening = letInOpening?.takeIf { it.groupId == groupId.lowercase() } ?: return
        letInOpening = null
        com.hushos.app.data.families.letInTarget(people, opening.waiting)?.let { askLetIn(groupId, it) }
    }

    /* Invite someone's dialog: opened, closed (never while sending), and sent. */
    fun askInvite(groupId: String) { if (inviting?.busy != true) inviting = InviteAsk(groupId) }
    fun dismissInvite() { if (inviting?.busy != true) inviting = null }
    /* The address as typed (never while sending), clearing the last refusal. */
    fun typeInvite(email: String) { inviting = inviting?.takeIf { !it.busy }?.copy(email = email, error = null) ?: inviting }
    /* Let them manage the family, switched (never while sending). */
    fun inviteManages(on: Boolean) { inviting = inviting?.takeIf { !it.busy }?.copy(manages = on) ?: inviting }

    fun sendInvite() {
        val ask = inviting ?: return
        if (ask.busy || ask.email.isBlank()) return
        val summary = list?.firstOrNull { it.id == ask.groupId } ?: return
        val s = begin() ?: return
        val address = ask.email.trim()
        supersedeLoads(ask.groupId)
        inviting = ask.copy(busy = true, error = null)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.invite(summary, address, ask.manages) } ?: return@launch
            offerContinue(summary.id, s)
            if (!gate.current(s) || inviting?.groupId != ask.groupId) return@launch
            result.onSuccess {
                inviting = null
                model.notice("Invitation sent to $address", untilRead = false)
                reloadManaged(ask.groupId, s)
            }.onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { inviting = null; model.lostSession(); return@launch }
                inviting = ask.copy(busy = false, error = inviteWords(error))
            }
        }
    }

    /* The leave dialog on screen, if any (LeaveAsk), and the family a leave landed for, until its page has moved on. */
    var leaving by mutableStateOf<LeaveAsk?>(null)
        private set
    var leftFamily by mutableStateOf<String?>(null)

    /* Leave family pressed on the page: the dialog opens (or stays as it is while a request is under way). */
    fun askLeave(groupId: String) { if (leaving?.busy != true) leaving = LeaveAsk(groupId) }

    /* Cancel: never while a request is under way. */
    fun dismissLeave() { if (leaving?.busy != true) leaving = null }

    /*
     * The dialog's Leave family: one request at a time, false (nothing sent) while one is under way. Its answer lands in
     * the model, whatever happened to the screen meanwhile: the plans or the words stay on the dialog; a leave that landed
     * closes it, says so, and tells the page to move on (leftFamily). `waiting`: what the dialog said waits in its folders, sent
     * through links; null where it couldn't say. Asked again, those links are turned off first: nobody who goes on sending can
     * keep them in the family.
     */
    fun confirmLeave(family: String, waiting: List<com.hushos.core.WaitingTold>? = emptyList()): Boolean {
        val ask = leaving ?: return false
        if (ask.busy) return false
        leaving = ask.copy(busy = true, error = null)
        model.familyScope.launch {
            val result = leave(ask.groupId, ask.plans.map { it.id }, waiting.orEmpty(), endLinks = ask.again != null && waiting != null)
            if (leaving?.groupId != ask.groupId) return@launch
            val outcome = result?.getOrElse { failed ->
                failed.rethrowIfCancelled()
                leaving = ask.copy(busy = false, error = FamilyWords.error(failed))
                return@launch
            } ?: run { leaving = null; return@launch }
            when (outcome) {
                is FamilySync.Leaving.EndsLapsed -> leaving = ask.copy(busy = false, plans = outcome.plans)
                is FamilySync.Leaving.Refused -> leaving = ask.copy(busy = false, error = outcome.words)
                is FamilySync.Leaving.Waiting -> {
                    val stopped = outcome.refusal.planStopped
                    // The plans named are over by then, as the server's words say.
                    leaving = ask.copy(busy = false, plans = if (stopped) emptyList() else ask.plans, error = if (stopped) outcome.refusal.says else null,
                        again = com.hushos.app.ui.sharing.AskedAgain(outcome.refusal, waiting.orEmpty()))
                    if (stopped) {
                        model.accountChanged()
                        // The family's page named it too.
                        plans.remove(ask.groupId)
                        begin()?.let { loadPlan(ask.groupId, it) }
                    }
                }
                is FamilySync.Leaving.Left -> {
                    leaving = null
                    // The leave landed either way; a wipe that failed is said, not hidden behind it.
                    if (outcome.removed.state == FamilyState.Wiped) model.notice("You left $family", untilRead = false)
                    else model.notice("Some family data is still on this device. Sign out to clear it.", untilRead = true)
                    leftFamily = ask.groupId
                    // Its storage and plan are its own again: Account's card and Plan and storage read them afresh.
                    model.accountChanged()
                }
            }
        }
        return true
    }

    /* Each family folder's walk on this phone (by lowercase workspace) while it runs or after it stopped. */
    val walks = mutableStateMapOf<String, WalkShown>()

    /* What the last walk of each folder (by workspace) did with its shares and links: its family and the tally, for managers. */
    val carryReports = mutableStateMapOf<String, Pair<String, com.hushos.app.data.families.CarryTally>>()

    /*
     * Sharing in family settings (docs/family-sharing-design.md 1): the change asked for, sent as a roster call through the
     * staging gate and the outbox (FamilySync.setSharing). A change that lets fewer people share ends their shares and links
     * at once, so it is asked first; a wider one goes at once.
     */
    var sharingAsk by mutableStateOf<SharingAsk?>(null)
        private set

    /* What the setting shows: the choice being sent, locked, until the member list is read again; else the list's. */
    fun sharing(groupId: String, view: FamilyView): com.hushos.core.SharingPolicy =
        sharingAsk?.takeIf { it.groupId == groupId && it.busy }?.to ?: view.sharing

    private fun viewOf(groupId: String): FamilyView? = (states[groupId] as? FamilyState.Accepted)?.view ?: shown[groupId]

    fun askSharing(groupId: String, to: com.hushos.core.SharingPolicy) {
        val view = viewOf(groupId) ?: return
        if (sharingAsk?.busy == true || to == view.sharing || view.unknownPolicies || !manages(groupId)) return
        sharingAsk = SharingAsk(groupId, to)
        if (!com.hushos.app.data.families.narrows(view.sharing, to)) confirmSharing()
    }

    fun dismissSharing() { if (sharingAsk?.busy != true) sharingAsk = null }

    fun confirmSharing() {
        val ask = sharingAsk?.takeIf { !it.busy } ?: return
        // Asked again here: a check can have got no answer while the question was up.
        if ((states[ask.groupId] as? FamilyState.Accepted)?.view?.unknownPolicies != false) { sharingAsk = null; return }
        val summary = list?.firstOrNull { it.id == ask.groupId } ?: run { sharingAsk = null; return }
        val s = begin() ?: return
        sharingAsk = ask.copy(busy = true)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.families.setSharing(summary, ask.to) }
            offerContinue(summary.id, s)
            if (result == null || !gate.current(s)) return@launch
            // Landed: shown by the member list itself before the setting is free again, whatever refresh is under way.
            if (result.getOrNull() == com.hushos.app.data.families.PolicyEnd.Landed) {
                readAgain(summary, s)
                if (!gate.current(s)) return@launch
            }
            sharingAsk = null
            sayCleared(s)
            val end = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                model.notice("Couldn’t change that. ${FamilyWords.error(error)}", untilRead = false)
                return@launch
            }
            when (end) {
                com.hushos.app.data.families.PolicyEnd.Landed -> { loadOutside(ask.groupId, s); refreshGrants(s) }
                is com.hushos.app.data.families.PolicyEnd.Pending -> model.notice("Saved on this device. ${end.words}", untilRead = false)
                is com.hushos.app.data.families.PolicyEnd.Refused -> model.notice("Couldn’t change that. ${end.words}", untilRead = false)
                com.hushos.app.data.families.PolicyEnd.Wiped -> refreshFamilies(force = true, session = s)
            }
        }
    }

    /*
     * Shared outside the family (a manager's list): every share and link made from the family's folders, each with its item's
     * item as this phone opens it through the folder's keys (null: it couldn't be named). Read when a manager's page opens,
     * and again when its member list or a folder's key change moves on. The read asked for last is the one shown: an earlier
     * one still naming its items would put back what a key change ended meanwhile.
     */
    val sharedOutside = mutableStateMapOf<String, List<Pair<com.hushos.app.data.families.OutsideShare, com.hushos.app.data.vault.Opened?>>>()
    val outsideErrors = mutableStateMapOf<String, String>()
    private val outsideReads = HashMap<String, Int>()
    var endAsk by mutableStateOf<EndAsk?>(null)
        private set

    /*
     * Shares this device left off a folder's list as it wrote it again, still live (FamilySharesEnding): said once, until
     * read, to the manager of this session whose device did it, by item name where this device can open them. Those of a
     * folder not shown yet (the background check ran with the app closed) wait on disk until it is (`show`).
     */
    private fun sayEnding() = model.familyScope.launch {
        val s = begin() ?: return@launch
        val user = s.owner.api.session.userId
        val left = gate.run(s) { s.owner.familyShares.ending(user) }?.getOrNull().orEmpty()
        for ((ws, nodeIds) in left) {
            val folder = shown.values.flatMap { it.areas }.firstOrNull { it.workspaceId.equals(ws, ignoreCase = true) } ?: continue
            val names = gate.run(s) { nodeIds.map { runCatching { s.owner.familyItemNamed(ws, it)?.name }.getOrNull() } }?.getOrNull() ?: return@launch
            if (gate.run(s) { s.owner.familyShares.told(user, ws, nodeIds) }?.getOrNull() != true || !gate.current(s)) continue
            com.hushos.app.data.families.endingWords(folder.name, names)?.let { model.notice(it, untilRead = true) }
        }
    }

    fun loadOutside(groupId: String, session: FamilySession? = null) = model.familyScope.launch {
        val s = session ?: begin() ?: return@launch
        if (!manages(groupId)) return@launch
        val read = (outsideReads[groupId] ?: 0) + 1
        outsideReads[groupId] = read
        val result = gate.run(s) {
            val sync = s.owner.families
            sync.outsideShares(groupId).map { it to runCatching { s.owner.familyItemNamed(it.workspaceId, it.nodeId) }.getOrNull() }
        }
        if (result == null || !gate.current(s)) return@launch
        // The session's end counts whichever read heard it; only an earlier read's list and words are dropped.
        if (result.exceptionOrNull() is NotAuthenticated) { model.lostSession(); return@launch }
        if (outsideReads[groupId] != read) return@launch
        result.onSuccess { rows ->
            sharedOutside[groupId] = rows
            outsideErrors.remove(groupId)
            // A question about a share that ended meanwhile goes with its row; one being ended here closes when that is answered.
            endAsk?.let { ask -> if (!ask.busy && ask.groupId == groupId && rows.none { it.first.id == ask.share.id }) endAsk = null }
        }.onFailure { error ->
            error.rethrowIfCancelled()
            outsideErrors[groupId] = FamilyWords.error(error)
        }
    }

    fun askEnd(groupId: String, share: com.hushos.app.data.families.OutsideShare) { if (endAsk?.busy != true) endAsk = EndAsk(groupId, share) }
    fun dismissEnd() { if (endAsk?.busy != true) endAsk = null }

    /* End: the share or link deleted (its maker or a manager may), then the list read again. */
    fun confirmEnd() {
        val ask = endAsk?.takeIf { !it.busy } ?: return
        val s = begin() ?: return
        endAsk = ask.copy(busy = true)
        model.familyScope.launch {
            val result = gate.run(s) { s.owner.endOutside(ask.share) }
            if (result == null || !gate.current(s)) return@launch
            endAsk = null
            result.onSuccess { ended -> if (!ended.listed) model.notice(com.hushos.app.data.families.END_UNLISTED, untilRead = true) }
            result.onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return@launch }
                if (error is com.hushos.app.data.families.RekeyUnfinished && !error.listed) model.notice(com.hushos.app.data.families.END_UNLISTED, untilRead = true)
                val name = sharedOutside[ask.groupId]?.firstOrNull { it.first.id == ask.share.id }?.second?.name ?: "the item"
                model.notice(if (error is com.hushos.app.data.families.RekeyUnfinished)
                    "Access to “$name” stopped, but its keys haven’t changed yet. ${com.hushos.app.ui.drive.StopWords.MANAGERS}"
                    else "Couldn’t end it. ${FamilyWords.error(error)}", untilRead = false)
            }
            loadOutside(ask.groupId, s)
            refreshGrants(s)
        }
    }
    /* Folders a walk of this model runs in now, and each run's last end with the wait before it is walked again. */
    private val walking = HashSet<String>()
    private val walkEnded = HashMap<String, Pair<Int, Long>>()

    /* The mailed invitation, as the sheet's own state ("" for a link whose token was cut off), drawn by Main. */
    var invitation by mutableStateOf<String?>(null)
    /* A member's check, drawn by Main so it outlives the row and the page it started from. */
    var checking by mutableStateOf<MemberCheck?>(null)

    fun invite(token: String?) { invitation = token ?: "" }

    /* The session a screen's families work begins in; null when signed out. */
    fun begin(): FamilySession? = gate.begin()
    fun current(session: FamilySession): Boolean = gate.current(session)
    /* The block against the session's own families, or null when that session ended or changed meanwhile. */
    suspend fun <T> run(session: FamilySession, block: (FamilySync) -> T): Result<T>? = gate.run(session) { block(session.owner.families) }

    /* A family folder's workspace: as this family listed it, or as the vault opened it through a family; never by id alone. */
    private fun workspaceOf(id: String): String? = folders.workspaceOfFolder(id) ?: model.currentVault?.familyNodes?.get(id)

    fun groupOfFolder(folderId: String): String? = folders.groupOf(folderId, ::workspaceOf)
    fun isFamilyFolder(folderId: String, opened: String? = null): Boolean = folders.isFamilyFolder(folderId, opened, ::workspaceOf)

    /* Whether a write's answer (`item`, into `folderId`) may be drawn: never into a family this phone no longer admits (removed, refused). */
    fun drawsAnswer(folderId: String, item: Opened): Boolean {
        val groupId = folders.groupOfWorkspace(item.node.workspaceId) ?: groupOfFolder(folderId) ?: return true
        return admits(states[groupId])
    }

    /* Whether this folder is no family's, or one's that is admitted here now (or not looked at yet). */
    fun admitsFolder(folderId: String): Boolean = groupOfFolder(folderId)?.let { admits(states[it]) } ?: true

    fun isFamilyItem(item: Opened): Boolean = isFamilyWorkspace(item.node.workspaceId)
    fun familyOf(item: Opened): String? = familyOf(item.node.workspaceId)
    fun familyOf(workspaceId: String): String? = folders.groupOfWorkspace(workspaceId)
    fun name(groupId: String): String = list?.firstOrNull { it.id == groupId }?.name ?: names[groupId] ?: "Family"

    /*
     * Check it's <name> for someone in a family, as the family page opens it (Info's "Added by" on a first-seen writer):
     * null when they aren't in the family's accepted member list now, or the family isn't listed.
     */
    fun memberCheck(groupId: String, userId: String, me: String): MemberCheck? {
        val summary = list?.firstOrNull { it.id == groupId } ?: return null
        val view = (states[groupId] as? FamilyState.Accepted)?.view ?: shown[groupId] ?: return null
        if (view.members.none { it.userId.equals(userId, ignoreCase = true) }) return null
        val named = details[groupId]?.members.orEmpty().filter { it.state == "active" }
        fun served(id: String) = named.firstOrNull { it.userId.equals(id, ignoreCase = true) }
        val who = served(userId)
        val organizer = view.members.firstOrNull { "billing" in it.roles && !it.userId.equals(me, ignoreCase = true) }?.let { served(it.userId) }
            ?.let { com.hushos.app.data.trust.firstNameOf(it.name) }
        return MemberCheck(summary, com.hushos.app.data.families.FamilyMemberRef(userId, who?.email.orEmpty(), who?.name ?: "Someone"),
            served(me)?.name?.let { com.hushos.app.data.trust.firstNameOf(it) } ?: "you", organizer)
    }

    /* The family's verdict for an item as it is now; null while it is being judged. */
    fun verdict(item: Opened): FamilyVerdict? = verdicts.of(item)

    /* The text editor's row (null: closed): its verdict is kept for it, apart from the listing's (FamilyVerdicts.hold). */
    fun holdForEditor(item: Opened?) = verdicts.hold(item)

    /*
     * Whether this device may write in the family folder `workspaceId` (iOS's familyWritable, the web's `writable`): its
     * family accepted here, the folder's keys checked at its latest version and its top folder opened. The vault asks the
     * ledger again on every write; this only decides what the screens offer.
     */
    fun writable(workspaceId: String): Boolean {
        val groupId = folders.groupOfWorkspace(workspaceId) ?: return false
        val view = (states[groupId] as? FamilyState.Accepted)?.view ?: return false
        val area = view.areas.firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) } ?: return false
        return area.openable && area.write == com.hushos.app.data.families.AreaWrite.WRITABLE
    }

    /* The same for an editor's save: false only where the family's accepted check says this device may only read; null where it can't be told now, a folder that didn't open among them. */
    fun mayWriteNow(workspaceId: String): Boolean? {
        if (writable(workspaceId)) return true
        val view = (states[folders.groupOfWorkspace(workspaceId)] as? FamilyState.Accepted)?.view ?: return null
        val area = view.areas.firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) } ?: return null
        return if (area.openable && area.write == com.hushos.app.data.families.AreaWrite.READ_ONLY) false else null
    }

    fun writable(item: Opened): Boolean = isFamilyItem(item) && writable(item.node.workspaceId)

    /*
     * Whether an editor may save `item` now, asked on the main thread and answered on any: its family's last acceptance still holds
     * (`FamilySync.saves`), or it is no family's. Without it no save goes, and the changes stay.
     */
    fun saves(item: Opened): () -> Boolean {
        val vault = model.currentVault
        val groupId = groupOf(item) ?: return { true }
        return { vault?.families?.saves(groupId) == true }
    }

    /* The same for the screens, drawn again with the family's state. */
    fun savesNow(item: Opened): Boolean {
        familyOf(item)?.let { states[it] }
        return saves(item)()
    }

    /* Whether a check of the family `item` is in came back since this session began, whatever it said: before that nothing has failed. */
    fun answered(item: Opened): Boolean = groupOf(item)?.let { states[it] } != null

    /* By the vault too, which knows a folder before the screens have its family. */
    private fun groupOf(item: Opened): String? = familyOf(item) ?: model.currentVault?.familyAreas?.get(item.node.workspaceId.lowercase())

    /* The check of the family `item` is in, asked again: by the list, where it is in none. */
    fun checkAgain(item: Opened) {
        val summary = list?.firstOrNull { it.id.equals(groupOf(item), ignoreCase = true) }
        model.familyScope.launch { if (summary != null) refreshFamily(summary) else refreshFamilies(force = true) }
    }

    /*
     * Whether the family's sharing setting lets this account share from the family folder `item` is in, as the member list
     * last accepted here says (AcceptedRosters.mayShare). The core asks again when the share's record is signed.
     */
    fun mayShare(item: Opened): Boolean {
        val groupId = folders.groupOfWorkspace(item.node.workspaceId) ?: return false
        return (states[groupId] as? FamilyState.Accepted)?.view?.mayShare == true
    }

    /*
     * Whether the key change route 25 names in this family folder hasn't reached `folder` yet (the web's waitsForKeyChange):
     * nothing new is wrapped under its key until it has (FolderCapabilities' `waiting`). A folder the walk already re-keyed
     * waits for nothing, though the walk goes on elsewhere in the family folder. Judged on the row as this phone holds it
     * now: a screen keeps the folder as it was opened, from before the walk reached it.
     */
    fun waiting(folder: Opened): Boolean {
        val groupId = folders.groupOfWorkspace(folder.node.workspaceId) ?: return false
        val now = model.itemIn(folder.node.workspaceId, folder.id) ?: folder
        val view = (states[groupId] as? FamilyState.Accepted)?.view ?: return false
        val rotation = view.areas.firstOrNull { it.workspaceId.equals(folder.node.workspaceId, ignoreCase = true) }?.rotation
        return com.hushos.app.ui.drive.waitsForKeyChange(rotation?.targetEpoch, now.node)
    }

    /* Whether `workspaceId` is a family folder this session knows of: a place a move may cross to from one's own files. */
    fun isFamilyWorkspace(workspaceId: String): Boolean =
        folders.groupOfWorkspace(workspaceId) != null || model.currentVault?.familyAreas?.containsKey(workspaceId.lowercase()) == true

    /*
     * The family folders this device may write in, each top folder with its family's name: the move picker's places beside
     * Files (iOS's writableFamilyRoots). A folder whose top didn't open here is left out: nothing could be moved into it.
     */
    fun familyNameOf(workspaceId: String): String? = folders.groupOfWorkspace(workspaceId)?.let(::name)

    /*
     * The family folders search and Recent look through (AreaIndex.kt), each to its family: every openable folder of a
     * family accepted now, or still shown while its last check got no answer (what was opened stays). Nothing of a family
     * refused, forked or removed.
     */
    fun indexable(): Map<String, String> = buildMap {
        for ((groupId, view) in shown) {
            val state = states[groupId]
            val areas = when {
                state is FamilyState.Accepted -> state.view.areas
                state is FamilyState.Failed && state.transient -> view.areas
                else -> continue
            }
            for (area in areas) if (area.openable) put(area.workspaceId, groupId)
        }
    }

    fun writableTops(): List<Pair<Opened, String>> = shown.flatMap { (groupId, view) ->
        view.areas.filter { writable(it.workspaceId) }.mapNotNull { area -> topFolder(area.workspaceId)?.let { it to name(groupId) } }
    }.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.first.name })

    /*
     * The family folders whose own tag list this phone reads (Home's tags, the tag sheet): each one whose top folder opened
     * here, with its place's name, "<family> › <folder>", writable or not. A read-only one shows its tags; only a writable
     * one changes them (FolderCapabilities' `tags`).
     */
    data class TagPlace(val workspaceId: String, val name: String, val writable: Boolean)

    fun tagPlaces(): List<TagPlace> = shown.flatMap { (groupId, view) ->
        view.areas.filter { it.openable }.map { area -> TagPlace(area.workspaceId, "${name(groupId)} › ${area.name}", writable(area.workspaceId)) }
    }.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })

    /*
     * A family folder's family checked again now, whatever the age of its last check: a tag write there met a key change
     * this phone hadn't caught up with. A check already out may have begun before the change: it is waited for, and the
     * family is checked again after it, so the write's second try never runs on what the phone knew before.
     */
    suspend fun catchUp(workspaceId: String) {
        val groupId = folders.groupOfWorkspace(workspaceId) ?: return
        val summary = list?.firstOrNull { it.id == groupId } ?: return
        syncDone[groupId]?.let { running -> kotlinx.coroutines.withTimeoutOrNull(CATCH_UP_WAIT_MS) { running.join() } }
        refreshFamily(summary)
    }

    /*
     * Each family folder's own tag list (docs/folder-capabilities.md, Tags), read for the places this phone can open now:
     * a place new to the set starts loading, one gone from it drops its list, and each read is shown only while its family
     * folder stands as it did when the read began (publishTags). No answer, or a list that didn't open, keeps one read
     * before; with none, the place says it couldn't be opened.
     */
    suspend fun refreshTags(session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        val places = tagPlaces().map { it.workspaceId.lowercase() }.toSet()
        tagPlacesSeen = places
        model.updateState { st -> st.copy(familyTags = st.familyTags.filterKeys { it in places } + (places - st.familyTags.keys).associateWith { FamilyTags.Loading }) }
        for (ws in places) {
            val epoch = s.owner.familyEpoch(ws)
            val result = gate.run(s) { s.owner.tags(ws).registry } ?: return
            val value = result.fold({ FamilyTags.Ready(it) }) { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return }
                FamilyTags.Unavailable((error as? com.hushos.app.data.drive.Refused)?.message ?: FamilyWords.error(error))
            }
            publishTags(s.owner, ws, epoch, value)
        }
    }

    /*
     * A family folder's tag list, shown: only for the vault it was read or written through, while that folder is still a
     * place this phone opens and its family's invalidation count (familyEpoch) is where it was when the read or save
     * began, so an answer that lands after the family was let go of (a removal, a fork, a refusal) shows nothing. A list
     * that didn't open never replaces one read before.
     */
    /* One try of a family folder's tag write: saved, met a key change on its way (TagKeysMoved), or failed (said already). */
    sealed interface TagSave {
        data class Saved(val registry: com.hushos.app.data.drive.TagRegistry) : TagSave
        data object Moved : TagSave
        data object Failed : TagSave
    }

    /*
     * A family folder's tag write, on the vault it began on (`began`), shown only while the folder stands as it did then.
     * One that met a key change checks the family again (catchUp) and tries once more, on that same vault, and only while
     * it is still the one in use and the folder's family epoch has not moved (a sign-in, a removal or a fork meanwhile):
     * otherwise the edit is dropped before anything is sent, never carried into another session or past a let-go.
     * `attempt` makes one try on the vault it is handed.
     */
    suspend fun saveTags(began: Vault, workspaceId: String, attempt: suspend (Vault) -> TagSave): com.hushos.app.data.drive.TagRegistry? {
        val ws = workspaceId.lowercase()
        val epoch = began.familyEpoch(ws)
        val stands = { model.currentVault === began && began.familyEpoch(ws) == epoch }
        var result = attempt(began)
        if (result is TagSave.Moved) {
            catchUp(ws)
            if (!stands()) return null
            result = attempt(began)
        }
        val registry = (result as? TagSave.Saved)?.registry ?: return null
        publishTags(began, ws, epoch, FamilyTags.Ready(registry))
        return registry
    }

    fun publishTags(vault: Vault, workspaceId: String, epoch: Long, value: FamilyTags): Boolean {
        val ws = workspaceId.lowercase()
        if (model.currentVault !== vault || vault.familyEpoch(ws) != epoch || tagPlaces().none { it.workspaceId.equals(ws, ignoreCase = true) }) return false
        model.updateState { st -> if (value is FamilyTags.Unavailable && st.familyTags[ws] is FamilyTags.Ready) st else st.copy(familyTags = st.familyTags + (ws to value)) }
        return true
    }

    /*
     * Who each family folder's items are open to beyond the family (GET .../grants, any member's to read), for its rows: read
     * with this account's own sharing, and when the family folders this phone opens change. Quiet: a failure keeps what was
     * read before, and without any the rows leave it out. Shown only while the folder stands as when the read began, as a
     * tag list is.
     */
    suspend fun refreshGrants(session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        for (ws in tagPlaces().map { it.workspaceId.lowercase() }.distinct()) {
            val epoch = s.owner.familyEpoch(ws)
            val result = gate.run(s) { s.owner.api.workspaceGrants(ws) } ?: return
            val grants = result.getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return }
                null
            } ?: continue
            if (model.currentVault !== s.owner || s.owner.familyEpoch(ws) != epoch || tagPlaces().none { it.workspaceId.equals(ws, ignoreCase = true) }) continue
            val index = com.hushos.app.ui.sharing.grantIndex(grants, java.time.Instant.ofEpochMilli(now()))
            model.updateState { st -> if (st.familyGrants[ws] == index) st else st.copy(familyGrants = st.familyGrants + (ws to index)) }
        }
    }

    /*
     * The family whose folders' Trash is beside My files': the one this person is in (the web's activeFamily); null for
     * someone in no family, who sees one Trash.
     */
    val trashFamily: GroupSummary? get() = list?.firstOrNull { it.kind == "family" && it.state == "active" }

    /* Why a family folder's row can't be restored or deleted here: what stays, stays for this. */
    fun trashRefusal(item: Opened): com.hushos.app.ui.drive.TrashRefused {
        val area = folders.groupOfWorkspace(item.node.workspaceId)?.let { shown[it] }?.areas?.firstOrNull { it.workspaceId.equals(item.node.workspaceId, ignoreCase = true) }
        return if (area?.write == com.hushos.app.data.families.AreaWrite.KEYS_CHANGED) com.hushos.app.ui.drive.TrashRefused.KEYS_CHANGED else com.hushos.app.ui.drive.TrashRefused.READ_ONLY
    }

    /* A family folder's top folder, by id as its family's check names it, and its name; a null id where it may not be written. */
    fun trashTop(workspaceId: String): Pair<String?, String> {
        val area = folders.groupOfWorkspace(workspaceId)?.let { shown[it] }?.areas?.firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) }
        return area?.root?.id?.takeIf { writable(workspaceId) } to (area?.name ?: "Family folder")
    }

    /* What a family's folders stand at as something begins, for `trashStands`. */
    class TrashMark internal constructor(val groupId: String?, internal val epochs: Map<String, Long>)

    fun trashMark(groupId: String?, session: FamilySession): TrashMark =
        TrashMark(groupId, groupId?.let { id -> folders.workspacesOf(id).associateWith(session.owner::familyEpoch) }.orEmpty())

    /*
     * Whether what began in `session` with `mark` may still show or send anything: the session is the one now, and the family
     * wasn't let go of, refused or shown differently meanwhile. A family cleared and accepted again doesn't count.
     */
    fun trashStands(mark: TrashMark, session: FamilySession): Boolean = gate.current(session) &&
        (mark.groupId == null || (shown.containsKey(mark.groupId) && admits(states[mark.groupId]) && mark.epochs.all { (ws, epoch) -> session.owner.familyEpoch(ws) == epoch }))

    /*
     * Whether a Trash run, or another delete for good, may still write into `workspaceId`: asked before each request and again as it goes. `trashStands` alone keeps
     * rows on screen through a family check that got no answer; this doesn't write through one (`writable` needs an accepted
     * check). My files' Trash reaches no family folder, and a family's only its own.
     */
    fun trashMayWrite(mark: TrashMark, session: FamilySession, workspaceId: String): Boolean = trashStands(mark, session) &&
        (if (mark.groupId == null) !isFamilyWorkspace(workspaceId) else familyOf(workspaceId).equals(mark.groupId, ignoreCase = true) && writable(workspaceId))

    /* A block of `session` against its own vault, off the main thread; null when the session ended or changed meanwhile. */
    suspend fun <T> inVault(session: FamilySession, block: (Vault) -> T): Result<T>? = gate.run(session) { block(session.owner) }

    /*
     * A request of this account's own drive, held to `session` as the families' are: what it answers, a failure and a 401
     * included, counts only while that session is the one in use, so an old one's 401 never signs a new one out.
     */
    private suspend fun <T : Any> own(session: FamilySession, failed: (Throwable) -> Unit, block: (Vault) -> T): T? {
        val result = inVault(session, block) ?: return null
        val error = result.exceptionOrNull() ?: return result.getOrThrow()
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) model.lostSession() else failed(error)
        return null
    }

    /* My files' Trash from this phone's copy until the server's is read: rows to look at (TrashState.kept), so nothing is done to them. */
    suspend fun showTrashFromDevice(session: FamilySession) {
        val held = own(session, {}) { java.util.Optional.ofNullable(it.trashFromDevice()) }?.orElse(null) ?: return
        val place = com.hushos.app.ui.drive.TrashPlace.Mine
        model.updateState { st ->
            val now = st.trashes[place] ?: com.hushos.app.ui.drive.TrashState()
            if (now.loaded || now.emptied || st.unloaded || session.owner.ownWorkspaceId == null) st else st.copy(trashes = st.trashes + (place to now.copy(kept = held)))
        }
    }

    /* Each read of My files' Trash as it began, and the last one shown: one begun before that shows nothing any more. */
    private var ownTrashReads = 0L
    private var ownTrashShown = 0L

    /*
     * The server said that nothing is left of what was `shown` of My files' Trash: no list asked for before now is shown any more. All
     * of it read, and empty, where that was everything; held to a question, it may hold something newer, which only a read can tell, as
     * it does what is left where only some of it went (null).
     */
    fun ownTrashEmptied(shown: com.hushos.app.data.drive.TrashShown?) {
        ownTrashShown = ++ownTrashReads
        val place = com.hushos.app.ui.drive.TrashPlace.Mine
        model.updateState { st ->
            val now = st.trashes[place] ?: com.hushos.app.ui.drive.TrashState()
            st.copy(trashes = st.trashes + (place to if (shown != null && shown.upTo == null) now.read(com.hushos.app.data.vault.TrashList()) else now.emptied()))
        }
    }

    /* My files' Trash read again, for the session it was asked in, never over a later read. Whether what is shown is from this read or a later one. */
    suspend fun refreshOwnTrash(session: FamilySession, failed: (Throwable) -> Unit): Boolean {
        val read = ++ownTrashReads
        val listed = own(session, { if (read > ownTrashShown || it is com.hushos.app.data.drive.DriveRefused) failed(it) }) { it.ownTrash() } ?: return false
        if (read <= ownTrashShown) return true
        ownTrashShown = read
        // The drive was refused while its Trash was read (Vault.dropDrive): nothing of it is drawn after that.
        if (session.owner.ownWorkspaceId == null) return false
        val place = com.hushos.app.ui.drive.TrashPlace.Mine
        model.updateState { st ->
            val now = st.trashes[place] ?: com.hushos.app.ui.drive.TrashState()
            st.copy(trashes = st.trashes + (place to now.read(listed)))
        }
        return true
    }

    /*
     * What was `shown` of My files' Trash deleted by the server in batches, until nothing is left or nothing moves; whether something is. Each
     * batch is asked for only while `session` is the one in use, and again as it goes. Cut short once some went, or may have without an
     * answer, the list from before is over too: nobody picks a row that is gone. Every batch carries what was shown, what waits from
     * links with it: refused for more of those, it stops there.
     */
    suspend fun drainOwnTrash(session: FamilySession, shown: com.hushos.app.data.drive.TrashShown, failed: (Throwable) -> Unit): Drained {
        var went = false
        var gone = 0
        var refused: com.hushos.app.data.drive.FilesWaiting? = null
        val unsure = said@{ error: Throwable ->
            refused = com.hushos.app.data.drive.FilesWaiting.of(error)
            if (refused != null) return@said
            if (com.hushos.app.data.drive.noAnswer(error) || error is Exception && com.hushos.app.data.families.unanswered(error)) went = true
            failed(error)
        }
        while (true) {
            val step = own(session, unsure) { it.emptyTrash(shown, com.hushos.app.data.vault.TrashGate(null) { gate.current(session) }) }
            gone += step?.purged ?: 0
            if (step != null && step.remaining <= 0) return Drained(left = false, gone)
            if (step != null && step.purged > 0) { went = true; continue }
            if (went && gate.current(session)) ownTrashEmptied(null)
            return Drained(left = true, gone, refused)
        }
    }

    /* What an emptying came to: whether something is left, how many items went, and what the server refused the rest for. */
    data class Drained(val left: Boolean, val gone: Int, val refused: com.hushos.app.data.drive.FilesWaiting? = null)

    private val trashReads = java.util.concurrent.atomic.AtomicLong()
    private var trashShown = 0L

    /*
     * The Trash of a family's folders, each one that opened here asked afresh, newest first, and whether one was left out.
     * Shown only while the family stands as it did when the read began, and never over a later read. A family not accepted
     * here says why, never an empty Trash.
     */
    suspend fun refreshTrash(groupId: String, session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        val place = com.hushos.app.ui.drive.TrashPlace.Family(groupId)
        fun update(change: (com.hushos.app.ui.drive.TrashState) -> com.hushos.app.ui.drive.TrashState) =
            model.updateState { st -> st.copy(trashes = st.trashes + (place to change(st.trashes[place] ?: com.hushos.app.ui.drive.TrashState()))) }
        val view = shown[groupId]
        if (view == null) {
            val state = states[groupId] ?: return
            if (gate.current(s)) update { it.copy(problem = FamilySync.checkWordsOf(state)) }
            return
        }
        val mark = trashMark(groupId, s)
        val read = trashReads.incrementAndGet()
        val result = gate.run(s) {
            com.hushos.app.data.vault.TrashList.joined(
                listOf(com.hushos.app.data.vault.TrashList(unopened = view.areas.any { !it.openable })) +
                    view.areas.filter { it.openable }.map { s.owner.familyTrash(it.workspaceId) },
            )
        } ?: return
        if (!trashStands(mark, s) || read < trashShown) return
        trashShown = read
        result.onSuccess { list -> update { it.read(list) }; model.updateState { it.copy(unreachable = false) } }
            .onFailure { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) return model.lostSession()
                if (FamilySync.unanswered(error)) model.updateState { it.copy(unreachable = true) }
                // Rows already shown stay, and the failure is said; with nothing to show, the place says why.
                if (model.state.value.trashes[place]?.loaded != true) update { it.copy(problem = FamilyWords.error(error)) }
                else if (!FamilySync.unanswered(error)) model.notice(FamilyWords.error(error), untilRead = false)
            }
    }

    /* The places with tag lists changed (a family accepted, a folder opened or let go of): their lists are read again. */
    private fun tagPlacesMoved(s: FamilySession) {
        val places = tagPlaces().map { it.workspaceId.lowercase() }.toSet()
        if (places == tagPlacesSeen) return
        tagPlacesSeen = places
        model.updateState { st -> st.copy(familyTags = st.familyTags.filterKeys { it in places }, familyGrants = st.familyGrants.filterKeys { it in places }) }
        if (places.isNotEmpty()) model.familyScope.launch { refreshTags(s) }
        if (places.isNotEmpty()) model.familyScope.launch { refreshGrants(s) }
    }

    /* A family folder's top folder, as the family page opened it (the move picker starts there): null when it didn't open. */
    fun topFolder(workspaceId: String): Opened? {
        val groupId = folders.groupOfWorkspace(workspaceId) ?: return null
        val root = shown[groupId]?.areas?.firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) }?.root ?: return null
        return model.itemIn(workspaceId, root.id) ?: heldFolder(workspaceId, root.id)
    }

    /*
     * Each family folder item's mark and Info lines, judged once per version of its row, a family at a time. A judgement
     * publishes only for the session and the family's trust generation it began under: one that finishes after the
     * family's pins, guard or sync moved is dropped, and the newer judgement stands.
     */
    fun judge(items: List<Opened>, session: FamilySession? = null) = model.familyScope.launch {
        val s = session ?: begin() ?: return@launch
        val due = items.filter { isFamilyItem(it) && verdict(it) == null }.groupBy { familyOf(it) }
        for ((groupId, group) in due) {
            groupId ?: continue
            val trust = verdicts.capture(groupId)
            val result = gate.run(s) { s.owner.families.verdicts(group.map { it.node }, groupId) } ?: return@launch
            if (!gate.current(s)) return@launch
            // A judgement that failed outright says "Couldn't check", never no mark.
            val judged = result.getOrElse { error -> error.rethrowIfCancelled(); group.map { FamilyVerdict.unchecked } }
            verdicts.publish(groupId, trust, group.zip(judged))
        }
    }

    /* What a family file's versions carry, by id. Couldn't check for each while its family isn't known here, or once the session moved on. */
    suspend fun versionMarks(item: Opened, versions: List<com.hushos.app.data.drive.VersionListView>): Map<String, FamilyMark> {
        val (groupId, s) = familyOf(item) to begin()
        val judged = if (groupId != null && s != null) gate.run(s) { s.owner.families.verdicts(versions, item.node, groupId) }?.takeIf { gate.current(s) } else null
        val verdicts = judged?.getOrElse { error -> error.rethrowIfCancelled(); null } ?: versions.map { FamilyVerdict.unchecked }
        return versions.zip(verdicts).mapNotNull { (version, verdict) -> verdict.mark?.let { version.id to it } }.toMap()
    }

    /* Moves with what families' verdicts rest on, for what is judged on screen. */
    val trustMoves: Long get() = verdicts.moves

    /* Every family mark judged again (a sync accepted, pins changed): what is on screen now, under a new trust generation. */
    fun rejudge(groupId: String? = null, session: FamilySession? = null) {
        verdicts.moved(groupId)
        // Recent's rows and Search's hits too: a family folder's file shown there from a folder never browsed keeps its mark.
        val state = model.state.value
        judge((state.folders.values.flatten() + state.recents + outside).filter { isFamilyItem(it) }
            .distinctBy { it.node.workspaceId.lowercase() + "|" + it.id + "|" + it.node.changeSeq }, session)
    }

    /*
     * Recent's rows as a read of them may publish them (`own`: this account's workspace): this drive's, and family folders'
     * only while their family is shown (`indexable`). A read begun before a removal, a fork or a refusal finishes after
     * its clear and never puts the family's names back.
     */
    fun stillShown(rows: List<Opened>, own: String?): List<Opened> {
        val admitted = indexable().keys.map { it.lowercase() }.toSet()
        return rows.filter { row -> row.node.workspaceId.equals(own, ignoreCase = true) || row.node.workspaceId.lowercase() in admitted }
    }

    /*
     * Recent as read, shown (`stillShown`, checked where it lands), and the family folders' rows in it judged: they carry
     * their family's marks, as in the family folder itself, whichever read brought them (a load, or a redraw after a sync).
     * Only while `from`, the vault they were read with, is the one in use: an answer that lands after a sign-out shows
     * nothing of that account, to nobody or to the next one.
     */
    fun showRecents(loaded: com.hushos.app.data.vault.Recents, from: Vault) {
        if (model.currentVault !== from) return
        val own = from.ownWorkspaceId
        model.updateState { it.copy(latest = stillShown(loaded.latest, own), recents = stillShown(loaded.rows, own), recentsRead = true) }
        judge(loaded.rows)
    }

    /*
     * The family folders' indexes (AreaIndex.kt) built or pulled for the session the pass began in: whether anything
     * changed; null when nothing changed, it failed, or that session ended or changed meanwhile, whose answer and errors
     * (a 401 included) are dropped, never the session now's.
     */
    suspend fun index(session: FamilySession? = null): Boolean? {
        val s = session ?: begin() ?: return null
        val areas = indexable()
        val result = gate.run(s) { s.owner.indexAreas(areas) } ?: return null
        return result.getOrElse { error ->
            error.rethrowIfCancelled()
            if (error is NotAuthenticated && gate.current(s)) model.lostSession()
            null
        }
    }

    /*
     * Why this account's families can't say that they don't hold `id`, in words: null once the server listed them, each was
     * checked and its folders were read to the end, all since `since`, or there is none. Only then is what a link names gone
     * (DriveViewModel.seek).
     */
    suspend fun unread(id: String, since: Long): String? {
        val s = begin() ?: return FamilyWords.NO_ANSWER
        // One that began after the tap (the app's own start asks too) is waited for, not asked beside.
        listRun?.takeIf { it.session.generation == s.generation && it.session.owner === s.owner && it.asked - since >= 0 }?.done?.join()
        if (listing?.let { it.asked - since < 0 || it.unsettled } != false) listFamilies(s)
        // One this phone knows that the server neither lists nor says is over may hold it.
        if (!gate.current(s) || listing?.let { it.asked - since >= 0 && !it.unsettled } != true) return FamilyWords.NO_ANSWER
        // Not served any more: one that was open may hold it all the same.
        if (served == false) return states.values.filter { it != FamilyState.Wiped }.firstNotNullOfOrNull(FamilySync::checkProblem)
        for (summary in list.orEmpty()) {
            if (summary.state != "active") continue
            syncDone[summary.id]?.join()
            fun checked() = asked[summary.id]?.let { it - since >= 0 } == true
            when (states[summary.id]) {
                // One whose last check got no answer is asked once more now, however short ago that was.
                null, is FamilyState.Failed, FamilyState.Waiting, FamilyState.Unchecked -> refreshFamily(summary, session = s)
                else -> if (!checked()) refreshFamily(summary, session = s)
            }
            val state = states[summary.id]?.takeIf { gate.current(s) && checked() } ?: return FamilyWords.NO_ANSWER
            if (state == FamilyState.Wiped) continue
            FamilySync.checkProblem(state)?.let { return it }
            // A folder whose keys didn't open here may hold it.
            if ((state as? FamilyState.Accepted)?.view?.areas?.any { !it.openable } == true) return FamilyWords.KEY_CHANGE_WAIT
        }
        fun read() = s.owner.areasRead(indexable().keys, id, since)
        // The pass that fills search and Recent may have read them all since then.
        if (!read()) index(s)
        return if (gate.current(s) && read()) null else FamilyWords.NO_ANSWER
    }

    /* Family rows on screen outside any folder listing and Recent (Search's hits): judged again with them. */
    @Volatile private var outside: List<Opened> = emptyList()
    fun showing(rows: List<Opened>) { outside = rows }

    /*
     * Route 2, then every family checked. A pass within a minute is reused unless `force` (a pull, a removed folder asked
     * again). A family this phone holds that the list no longer names is asked about (route 5), and dropped only on the
     * server's not-member. A server without families shows none; no answer leaves what was shown.
     */
    suspend fun refreshFamilies(force: Boolean = false, maxAgeMs: Long = 60_000, session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        // A pass already under way (the app's start asks from two places at once) is waited for, not run twice: once it
        // has listed, the due check below finds nothing to do. Never from inside a pass (it would wait for itself), and
        // never for a forced pass, which asks again on purpose.
        // Only a pass of this very session: one an ended session left stalled (a sign-out and back in meanwhile) is never
        // waited for, and reset() lets go of it.
        val running = passRunning?.takeIf { it.first.generation == s.generation && it.first.owner === s.owner }?.second
        if (!force && running != null && running.isActive && currentCoroutineContext()[InFamilyPass] == null) running.join()
        if (!gate.current(s) || !familiesDue(now(), syncedAt, list != null && !listRefused, force, maxAgeMs)) return
        val pass = kotlinx.coroutines.Job()
        passRunning = s to pass
        try {
            withContext(InFamilyPass()) { runFamilyPass(s) }
        } finally {
            pass.complete()
            if (passRunning?.second === pass) passRunning = null
        }
    }

    /*
     * HushOS is on screen again since `since`: refreshFamilies, and the list asked for anew where that reused a pass from before.
     * Whether a stand-in takes over goes by a list asked for since (Here).
     */
    suspend fun cameBack(since: Long) {
        val s = begin() ?: return
        refreshFamilies(session = s)
        if (gate.current(s) && listAsked?.let { it - since >= 0 } != true) listFamilies(s)
    }

    /* When route 2 was last asked for here, answered or not. */
    private var listAsked: Long? = null

    /* The pass refreshFamilies runs, one at a time unless forced, with the session it runs for. */
    private var passRunning: Pair<FamilySession, kotlinx.coroutines.CompletableJob>? = null
    private class InFamilyPass : kotlin.coroutines.AbstractCoroutineContextElement(Key) {
        companion object Key : kotlin.coroutines.CoroutineContext.Key<InFamilyPass>
    }

    private suspend fun runFamilyPass(s: FamilySession) {
        val listed = listFamilies(s) ?: return
        if (gate.current(s)) syncedAt = now()
        // One pass: route 25 asked once for every family listed, in this coroutine only (FamilySync.pass).
        withContext(FamilySync.pass()) {
            for (summary in listed) {
                if (!gate.current(s) || listRefused) return@withContext
                refreshFamily(summary, session = s)
            }
        }
    }

    /* Route 2, and what became of a family it stopped listing: the families it listed, null without an answer. None is checked. */
    private suspend fun listFamilies(s: FamilySession): List<GroupSummary>? {
        val run = ListRun(s, System.nanoTime()).also { listRun = it; listAsked = it.asked }
        try { return listNow(s, run.asked) } finally {
            if (listRun === run) listRun = null
            run.done.complete()
        }
    }

    private suspend fun listNow(s: FamilySession, asked: Long): List<GroupSummary>? {
        listenForRemovals(s)
        val result = gate.run(s) {
            s.owner.families.let { sync ->
                val (listed, gone) = sync.listReconciling()
                Found(listed, gone, sync.unsettled(listed), sync.unlisted(listed))
            }
        } ?: return null
        result.onSuccess { (listed, gone, unsettled, unlisted) ->
            listing = Listing(asked, unlisted.isNotEmpty())
            listed.forEach { names[it.id] = it.name }
            list = listed
            served = true
            listRefused = false
            // A family this account is in has its due work checked in the background too, the app closed or not; so does
            // one this phone still keeps whose removal isn't settled (only a confirmed not-member lets it go).
            model.familyWork(listed.any { it.state == "active" } || unsettled.isNotEmpty() || gone.any { it.state != FamilyState.Wiped })
            // Every removal found so far, by this pass or by the background work through the same vault.
            applyRemovals(s)
        }.onFailure { listFailed(it, asked, states, s) }
        return result.getOrNull()?.listed
    }

    private fun listFailed(error: Throwable, asked: Long, states: Map<String, FamilyState>, s: FamilySession) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) return model.lostSession()
        val met = FamilyListFailure(error, served, states)
        if (met.unserved) { list = null; served = false; listing = Listing(asked, unsettled = false) }
        // Refused, they close; no answer, and what was shown stays. The live sync asks again.
        if (met.refused) listRefused = true
        for ((groupId, state) in met.closed) close(groupId, state, s)
    }

    /* Every minute or so while the app is on screen (the live sync's tick): a removal elsewhere reaches an open app. */
    suspend fun tick() {
        if (ticks++ % 6 == 0 && FamilyListFailure.asksAgain(served, states)) refreshFamilies(maxAgeMs = FAMILY_TICK_AGE_MS)
    }

    /*
     * One family checked again. Skipped while a join screen is open for it, unless the join screen asks. While the families' list
     * is refused that is asked for instead: one that comes has every family in it checked.
     */
    suspend fun refreshFamily(summary: GroupSummary, fromJoin: Boolean = false, session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        if (listRefused && gate.current(s)) {
            refreshFamilies(force = true, session = s)
            if (listRefused || !fromJoin) return
        }
        if (!gate.current(s) || syncing[summary.id] == true || (!fromJoin && (joining[summary.id] ?: 0) > 0)) return
        syncing[summary.id] = true
        val done = kotlinx.coroutines.Job().also { syncDone[summary.id] = it }
        var checked: com.hushos.app.data.families.FamilyView? = null
        val began = System.nanoTime()
        try {
            val revised = (gate.run(s) { s.owner.families.syncRevised(summary) } ?: return).getOrElse { error ->
                error.rethrowIfCancelled()
                if (error is NotAuthenticated) { model.lostSession(); return }
                FamilySync.Revised(FamilyState.Failed.of(error), 0L)
            }
            asked[summary.id] = began
            show(revised.state, summary, s, revised.revision.takeIf { it > 0L })
            // Removals from its folders' lists of shares still owed on this phone, written with this check (quietly: an end
            // that left one owed said so already, and the next check tries again).
            (revised.state as? FamilyState.Accepted)?.view?.let { view ->
                checked = view
                gate.run(s) { s.owner.settleOwedRemovals(view.areas.map { it.workspaceId }) }
            }
        } finally {
            // A reset cleared it already; the next session may be checking the same family by now.
            if (gate.current(s)) syncing.remove(summary.id)
            syncDone.remove(summary.id, done)
            done.complete()
        }
        // What is shared in its folders now, seen by this phone (quietly: missed, the next check does it). After the check is
        // over: while one runs, another asked for (a change that just landed) is skipped, and this would hold it open longer.
        checked?.let { view ->
            gate.run(s) { s.owner.families.seeFamilyShares(summary.id, view) }
            // On its own: whoever asked for the check doesn't wait while folders get new keys.
            model.familyScope.launch { finishDue(summary, s) }
        }
    }

    /*
     * The member list read again after a change to it, whatever refresh is under way, and shown by the time this returns.
     * Its folders are listed again behind it, and what each check sees to: that can take a while, and nothing about the
     * list waits for it.
     */
    private suspend fun readAgain(summary: GroupSummary, s: FamilySession) {
        val revised = (gate.run(s) { s.owner.families.syncRevised(summary) } ?: return).getOrElse { error ->
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) model.lostSession()
            return
        }
        // Undispatched: the new list is shown before this goes on, not when its turn comes.
        model.familyScope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
            show(revised.state, summary, s, revised.revision.takeIf { it > 0L })
            (revised.state as? FamilyState.Accepted)?.view?.let { view ->
                gate.run(s) { s.owner.settleOwedRemovals(view.areas.map { it.workspaceId }) }
                gate.run(s) { s.owner.families.seeFamilyShares(summary.id, view) }
            }
        }
    }

    /* A family folder on screen checks its family again when the last check is older than `maxAge`. */
    suspend fun refreshIfStale(folderId: String, maxAgeMs: Long, session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        val groupId = groupOfFolder(folderId) ?: return
        val summary = list?.firstOrNull { it.id == groupId } ?: return
        if (now() - (checkedAt[groupId] ?: 0L) < maxAgeMs) return
        refreshFamily(summary, session = s)
    }

    fun openJoin(groupId: String) { joining[groupId] = (joining[groupId] ?: 0) + 1 }
    fun closeJoin(groupId: String) { joining[groupId] = ((joining[groupId] ?: 1) - 1).coerceAtLeast(0) }

    /* A join that finished on the join screen: shown as a sync's would be, with route 2 read again (no second acceptance). */
    suspend fun joined(groupId: String, state: FamilyState, session: FamilySession, revision: Long? = null) {
        if (!gate.current(session)) return
        val asked = System.nanoTime()
        gate.run(session) { session.owner.families.list() }?.onSuccess { listed ->
            list = listed
            served = true
            listRefused = false
            listed.forEach { names[it.id] = it.name }
            syncedAt = now()
            // In a family now: its due work is checked in the background from here on, whether or not anything is due yet.
            model.familyWork(listed.any { it.state == "active" })
        }?.onFailure { listFailed(it, asked, states + (groupId to state), session) }
        if (!gate.current(session) || waitsForList(state)) return
        val summary = list?.firstOrNull { it.id == groupId } ?: run {
            if (!later(groupId, state, revision)) return
            states[groupId] = state
            rejudge(groupId, session)
            return
        }
        show(state, summary, session, revision)
    }

    /*
     * A sync's outcome a screen ran itself (Check it's Sam's "Getting the latest"), shown as any sync's is when it is a
     * later look at the family than what is on screen (its revision, taken inside the family's turn): a check queued
     * behind a background check shows what it found after it. A fork or a removal always shows. False when nothing was.
     */
    /*
     * They match met a removal (FamilyRemovedNow): the family shows what the removal left under its revision, and the
     * sheet gets the words to show with Try again when it couldn't finish (null when the family was wiped).
     */
    suspend fun removedDuringCheck(removed: FamilyRemovedNow, summary: GroupSummary, session: FamilySession): String? {
        adopt(removed.removed.state, summary, session, removed.removed.revision)
        return (removed.removed.state as? FamilyState.Failed)?.words
    }

    suspend fun adopt(state: FamilyState, summary: GroupSummary, session: FamilySession, revision: Long?): Boolean {
        if (!gate.current(session)) return false
        return show(state, summary, session, revision)
    }

    /* Each family folder listing's start order, and the latest one shown per folder. */
    private val listings = java.util.concurrent.atomic.AtomicLong()
    private val listed = HashMap<String, Long>()

    /* The revision of what each family shows now (FamilySync.syncRevised); an answer at or below it is older. */
    private val shownRevision = HashMap<String, Long>()

    /*
     * Whether an answer at `revision` may replace what `groupId` shows: a later look, or a fork or a removal. An answer
     * with no revision (a sync that failed outside its turn) shows only while nothing ordered has.
     */
    private fun later(groupId: String, state: FamilyState, revision: Long?): Boolean {
        val shown = shownRevision[groupId] ?: Long.MIN_VALUE
        if (revision == null && shown != Long.MIN_VALUE && state !is FamilyState.Fork && state != FamilyState.Wiped) return false
        if (revision != null && revision <= shown && state !is FamilyState.Fork && state != FamilyState.Wiped) return false
        if (revision != null && revision > shown) shownRevision[groupId] = revision
        return true
    }

    /*
     * What a family's proof purged (a share's kept files, kept folders and copies in a folder now proven a family's) leaves
     * the screens: On this phone's rows and the thumbnails drawn from them. The files themselves went with the proof.
     */
    private fun dropPurged(vault: Vault) {
        val purged = vault.drainFamilyPurged().map { it.lowercase() }.toSet()
        if (purged.isEmpty()) return
        model.updateState { st ->
            // Never what is kept as the family's own, by the same ids: the proof left it.
            st.copy(offline = st.offline.filter { it.family != null || it.id.lowercase() !in purged }, keptFolders = st.keptFolders.filter { it.family != null || it.id.lowercase() !in purged },
                thumbnails = st.thumbnails.filterKeys { thumbnailItem(it).lowercase() !in purged })
        }
    }

    /* Whether a family folder may be listed in this family state: accepted, or no answer (what was opened stays). Never refused. */
    private fun admits(state: FamilyState?): Boolean = state?.letsGo != true

    /* Whether `state`, which would have a family open, waits for the families' list: a check that was out when that was refused. */
    private fun waitsForList(state: FamilyState): Boolean = listRefused && !state.letsGo

    private suspend fun show(state: FamilyState, summary: GroupSummary, s: FamilySession, revision: Long? = null): Boolean {
        if (!gate.current(s) || waitsForList(state) || !later(summary.id, state, revision)) return false
        val sync = s.owner.families
        val previous = states[summary.id]
        if (previous?.staysClosed(state) == true) { refreshed[summary.id] = (refreshed[summary.id] ?: 0) + 1; return false }
        states[summary.id] = state
        checkedAt[summary.id] = now()
        refreshed[summary.id] = (refreshed[summary.id] ?: 0) + 1
        // The trust generation moves only with a sync that changed something: an accepted one (rejudge) or a clear. No
        // answer keeps the rows on screen with the verdicts they had ("Keys don't match" stays said).
        folders.noteAreas(sync.familyAreas())
        // Before the purged ids are drained: a kept page known only by its node is judged against them.
        model.recheckViewer()
        dropPurged(s.owner)
        when {
            state is FamilyState.Accepted -> {
                shown[summary.id] = state.view
                state.view.areas.forEach { area -> area.root?.let { folders.noteRoot(it.id, summary.id, it.workspaceId) } }
                tagPlacesMoved(s)
                sync.detail(summary.id)?.let { details[summary.id] = it }
                noteStopKeys(summary.id, s)
                if (!gate.current(s)) return true
                // Listed again, not only judged again: a walk since may have re-keyed every row on screen; folders a
                // refusal, a fork or a removal took off screen open again now.
                val again = model.state.value.folders.filter { (id, items) -> groupOfFolder(id) == summary.id || items.any { familyOf(it) == summary.id } }.keys +
                    problems.keys.filter { groupOfFolder(it) == summary.id }
                for (id in again) {
                    if (!gate.current(s)) return true
                    refreshFolder(id, s)
                }
                if (!gate.current(s)) return true
                rejudge(summary.id, s)
                startWalks(summary, state.view, s)
                sayEnding()
            }
            // No answer: what this phone opened before stays on screen, read only.
            state is FamilyState.Failed && state.transient -> {}
            else -> {
                val roots = (previous as? FamilyState.Accepted)?.view?.areas?.mapNotNull { it.root?.id }.orEmpty()
                clear(summary.id, roots, s, details = state == FamilyState.Wiped, problem = when {
                    state == FamilyState.Wiped -> FamilyProblem.Removed
                    // An app too old for the server says so in each folder's place: opening the family again wouldn't help.
                    state is FamilyState.Failed && state.outdated -> FamilyProblem.Words(state.words)
                    else -> FamilyProblem.Words(FamilyWords.OPEN_AGAIN)
                })
                if (state == FamilyState.Wiped) model.familyEnded(summary.id)
            }
        }
        return true
    }

    /*
     * The walks a sync found this phone has its own reason to run (ownReasonToWalk), each in the background of the screen,
     * one per folder: when one ends (walked, ended elsewhere, or stopped) the run waits before it is walked again here, longer
     * each time (the web's walkRetries), so a run route 25 still names right after it finished never spins walk, sync,
     * walk. A finished walk checks the family again, so its page stops showing the key change; a stopped one says why and
     * hands the run to the background work, which tries again with the app closed.
     */
    private fun startWalks(summary: GroupSummary, view: FamilyView, s: FamilySession) {
        val running = view.areas.filter { it.rotating }.map { it.workspaceId.lowercase() }.toSet()
        walks.keys.filter { walks[it]?.groupId == summary.id && it !in running && it !in walking }.forEach { walks.remove(it) }
        val due = view.areas.mapNotNull { it.walkTarget() }
        for (target in due) {
            val ws = target.workspaceId.lowercase()
            val key = "$ws:" + (target.rotationId ?: "${target.nodeId}@${target.targetEpoch}")
            if (ws in walking || now() < (walkEnded[key]?.second ?: 0L)) continue
            if (s.owner.families.leftForUpdate(target)) {
                walks[ws] = WalkShown(summary.id, walks[ws]?.done ?: 0, com.hushos.app.data.families.WALK_OUTDATED)
                continue
            }
            // Handed to the background work as well, in case the app goes. Not while one waits: each check would scan its folder again.
            model.walkSoon()
            walking.add(ws)
            walks[ws] = WalkShown(summary.id, 0, walks[ws]?.error, walks[ws]?.waiting)
            model.familyScope.launch {
                var done = 0
                var tally = com.hushos.app.data.families.CarryTally()
                val result = gate.run(s) {
                    s.owner.families.walk(summary.id, target, progress = { count ->
                        done = count
                        model.familyScope.launch { if (gate.current(s) && ws in walking) walks[ws] = WalkShown(summary.id, count, null) }
                    }, carried = { tally = it })
                }
                walking.remove(ws)
                if (result == null || !gate.current(s)) return@launch
                val attempts = (walkEnded[key]?.first ?: 0) + 1
                walkEnded[key] = attempts to now() + walkWait(attempts)
                result.onSuccess {
                    walks.remove(ws)
                    // What the walk did with the folder's shares and links, for the family's managers to look over.
                    if (tally.any) carryReports[ws] = summary.id to tally
                    refreshFamily(summary, session = s)
                }.onFailure { error ->
                    error.rethrowIfCancelled()
                    if (error is NotAuthenticated) { model.lostSession(); return@launch }
                    if (error is com.hushos.app.data.families.WalkWaits) {
                        // Nothing failed: its shared items wait for the folder's list. Two minutes, no attempt counted (the web's walks.ts).
                        walkEnded[key] = (attempts - 1) to now() + LIST_WAIT_MS
                        walks[ws] = WalkShown(summary.id, done, null, error.message)
                        return@launch
                    }
                    walks[ws] = WalkShown(summary.id, done, walkWords(error))
                    if (error !is com.hushos.app.data.families.WalkOutdated) model.walkSoon()
                }
            }
        }
    }

    /*
     * Leaving (route 20), then this phone's wipe of the family (FamilySync.leave): on a leave, the family shows as removed
     * and every folder of it says so, route 2 is read again, and the background walks stop when no family is left. Null
     * when the session ended meanwhile.
     */
    suspend fun leave(
        groupId: String, endsLapsed: List<String>, waiting: List<com.hushos.core.WaitingTold> = emptyList(), endLinks: Boolean = false, session: FamilySession? = null,
    ): Result<FamilySync.Leaving>? {
        val s = session ?: begin() ?: return null
        val result = gate.run(s) { s.owner.families.leave(groupId, endsLapsed, waiting, endLinks) } ?: return null
        val left = result.getOrNull() as? FamilySync.Leaving.Left
        if (left != null && gate.current(s)) {
            val revised = left.removed
            if (revised.state == FamilyState.Wiped) removed(groupId, s, revised.revision)
            else unlistedFailed(groupId, revised.state, s, revised.revision)
            walks.keys.filter { walks[it]?.groupId == groupId }.forEach { walks.remove(it) }
            // Route 2 read again on its own: the screen that asked moves on now, never after the list.
            model.familyScope.launch { refreshFamilies(force = true, session = s) }
        }
        if (result.exceptionOrNull() is NotAuthenticated) model.lostSession()
        return result
    }

    /* Route 3 read for a family whose check didn't land (Leave family needs its members): kept as a sync's would be. */
    suspend fun loadMembers(groupId: String, session: FamilySession) {
        val result = gate.run(session) { session.owner.families.members(groupId) } ?: return
        result.getOrNull()?.let { if (gate.current(session)) { details[groupId] = it; noteStopKeys(groupId, session) } }
    }

    /* The family's plan, read for its page; one that couldn't be read leaves what the page showed, or says so (FamilyPlan.after). */
    suspend fun loadPlan(groupId: String, session: FamilySession) {
        val question = (planReads[groupId] ?: 0) + 1
        planReads[groupId] = question
        val read = run(session) { sync -> com.hushos.app.data.families.FamilyPlan.read(sync.vault.context, sync.vault.api.session, groupId) } ?: return
        if (!gate.current(session) || planReads[groupId] != question) return
        plans[groupId] = com.hushos.app.data.families.FamilyPlan.after(plans[groupId], read)
    }

    /*
     * Removals a caller of the session's family sync found (FamilySync.takeRemovals): this model's own pass, or the
     * background work using the app's vault, which never reaches these screens otherwise. Each shown as a sync's Wiped
     * is (or, a wipe that couldn't finish, as refused), ordered by its revision.
     */
    private suspend fun applyRemovals(s: FamilySession) {
        if (!gate.current(s)) return
        for (found in s.owner.families.takeRemovals()) {
            val groupId = found.groupId ?: continue
            // A family still listed shows the state as its own sync's would (a fork's warning, a refusal's words, its
            // rows and marks let go of); one no longer listed as a removal found while unlisted.
            val summary = list?.firstOrNull { it.id == groupId }
            when {
                summary != null -> show(found.state, summary, s, found.revision)
                found.state == FamilyState.Wiped -> removed(groupId, s, found.revision)
                else -> unlistedFailed(groupId, found.state, s, found.revision)
            }
        }
    }

    /* The session's family sync tells this model when anyone found a removal: shown on the families' scope. */
    private fun listenForRemovals(s: FamilySession) {
        s.owner.families.onRemovals = { model.familyScope.launch { applyRemovals(s) } }
        val lists = s.owner.familyState.lists
        if (heardIn !== lists) { heardIn?.drop(looked); heardIn = lists }
        lists.listen(looked)
        model.here?.follow(s.owner.families, lost = { if (gate.current(s)) model.lostSession() }) { groupId -> model.familyScope.launch { readTakeoverAgain(groupId) } }
    }
    /* What "I'm here" goes by moved, whoever moved it. */
    private val looked: () -> Unit = { model.familyScope.launch { model.here?.look() } }
    private var heardIn: com.hushos.app.data.families.NewestList? = null

    /* The session ended, or the screens' model goes while the session, whose list outlives it, goes on. */
    fun letGo() {
        model.here?.detach()
        heardIn?.drop(looked); heardIn = null
    }

    /*
     * After a stop, or news of a take-over (the lists asked for before were outdated): the list and the family are read again
     * and say themselves what is so. A read already on its way ends first, since somebody may wait for it.
     */
    private suspend fun readTakeoverAgain(groupId: String) {
        val s = begin() ?: return
        while (gate.current(s)) (listRun?.done ?: break).join()
        if (!gate.current(s)) return
        val listed = listFamilies(s)
        // Without an answer now, the next tick asks.
        if (listed == null && gate.current(s)) syncedAt = 0L
        val summary = listed?.firstOrNull { it.id == groupId } ?: return
        while (gate.current(s)) (syncDone[groupId] ?: break).join()
        refreshFamily(summary, session = s)
    }

    /* A family the server says this account is no longer in, found while it wasn't listed: shown as a sync's Wiped is. */
    private fun removed(groupId: String, s: FamilySession, revision: Long) {
        // Ordered like every other answer: a member check's Accepted from before this removal never shows after it.
        if (!later(groupId, FamilyState.Wiped, revision)) return
        val roots = ((states[groupId] as? FamilyState.Accepted)?.view ?: shown[groupId])?.areas?.mapNotNull { it.root?.id }.orEmpty()
        states[groupId] = FamilyState.Wiped
        checkedAt[groupId] = now()
        refreshed[groupId] = (refreshed[groupId] ?: 0) + 1
        clear(groupId, roots, s, details = true, problem = FamilyProblem.Removed)
        model.familyEnded(groupId)
    }

    /*
     * A family the server says this account is no longer in, found while it wasn't listed, whose wipe couldn't finish (its
     * guard not stored): refused, so what was drawn of it goes and its folders say its words until a later list wipes it.
     */
    private fun unlistedFailed(groupId: String, state: FamilyState, s: FamilySession, revision: Long) {
        if (!later(groupId, state, revision)) return
        close(groupId, state, s)
    }

    /* A family closed for what its list said: nothing of it is open here, and nothing of it goes from this phone. */
    private fun close(groupId: String, state: FamilyState, s: FamilySession) {
        val roots = ((states[groupId] as? FamilyState.Accepted)?.view ?: shown[groupId])?.areas?.mapNotNull { it.root?.id }.orEmpty()
        states[groupId] = state
        checkedAt[groupId] = now()
        refreshed[groupId] = (refreshed[groupId] ?: 0) + 1
        clear(groupId, roots, s, details = false, problem = FamilyProblem.Words((state as? FamilyState.Failed)?.words ?: FamilyWords.OPEN_AGAIN))
    }

    /*
     * What this phone drew and decrypted of a family that isn't accepted now (the web's deleteMirrors): its folders'
     * lists, thumbnails and marks, and the plaintext copies opened from them. The folders stay family folders.
     */
    private fun clear(groupId: String, roots: List<String>, s: FamilySession, details: Boolean, problem: FamilyProblem) {
        val ids = folders.cleared(groupId, model.state.value.folders, roots)
        val items = folders.wipeIds(groupId, model.state.value.folders, s.owner.familyNodes)
        val workspaces = folders.workspacesOf(groupId)
        val spaces = workspaces.map { it.lowercase() }.toSet()
        // Home's Recent and search's latest rows of its folders (AreaIndex.kt) go in the same step, names and all.
        val theirs = { item: Opened -> item.node.workspaceId.lowercase() in spaces || item.id.lowercase() in items }
        model.updateState { st ->
            st.copy(
                // The family's tag lists go with it: a tag chosen on Home stops showing its files.
                familyTags = st.familyTags.filterKeys { it !in workspaces.map(String::lowercase) },
                familyGrants = st.familyGrants.filterKeys { it !in workspaces.map(String::lowercase) },
                trashes = st.trashes - com.hushos.app.ui.drive.TrashPlace.Family(groupId),
                folders = st.folders.filterKeys { it.lowercase() !in ids }, unread = st.unread.filterKeys { it.lowercase() !in ids },
                // Rows drawn from the family's own writes' answers, wherever they wait to be listed.
                ahead = st.ahead.filterKeys { it.lowercase() !in ids }.mapValues { (_, rows) -> rows.filterNot { theirs(it.row) } }.filterValues { it.isNotEmpty() },
                thumbnails = st.thumbnails.filterKeys { thumbnailItem(it) !in items && thumbnailItem(it) !in ids }, failedFolders = st.failedFolders - ids,
                recents = st.recents.filterNot(theirs), latest = st.latest.filterNot(theirs),
                // A Markdown file of the family's open in the viewer closes with the rest; its copy is deleted below.
                reading = st.reading?.takeUnless { r -> r.workspace in workspaces || r.node?.lowercase()?.let { it in items || it in ids } == true },
                versions = st.versions?.takeUnless { it.workspaceId in workspaces || it.id.lowercase() in ids },
                versionsJudged = st.versionsJudged?.takeUnless { it.shown.item.node.workspaceId in workspaces || it.shown.item.id.lowercase() in ids },
                // The viewer too, when it pages through any of the family's files: what it read of them goes with it.
                viewing = st.viewing?.takeUnless { com.hushos.app.ui.viewers.ViewerPages.inWorkspaces(it, workspaces) },
            )
        }
        // The family's zip open in the viewer closes too: its listing and password go, its downloads stop.
        model.closeArchiveIn(workspaces, items + ids)
        for (id in ids) problems[id] = problem
        // The sync's forget deleted the copies of the folders its records know; these are the ones this session saw.
        s.owner.forgetFamilyCopies(workspaces)
        // And what was said of items put right in them.
        model.forgetRestoredIn(workspaces)
        verdicts.moved(groupId)
        shown.remove(groupId)
        tagPlacesSeen = tagPlaces().map { it.workspaceId.lowercase() }.toSet()
        if (details) {
            this.details.remove(groupId); plans.remove(groupId)
            // A plan still on its way is of the family as it was.
            planReads[groupId] = (planReads[groupId] ?: 0) + 1
        }
    }

    /*
     * A family folder listed: its family checked first when the last check is a few minutes old. A folder of a family the
     * server says this account was removed from stays said as such (asked again first, on a pull), and a removal that
     * lands while the listing is out wins over its answer. Everything after a suspension checks the session it began in.
     */
    suspend fun refreshFolder(id: String, session: FamilySession? = null) {
        val s = session ?: begin() ?: return
        val vault = s.owner
        fun removed(): Boolean {
            val groupId = groupOfFolder(id) ?: return false
            if (states[groupId] != FamilyState.Wiped) return false
            model.updateState { it.copy(folders = it.folders - id, ahead = it.ahead - id, loading = it.loading - id) }
            problems[id] = FamilyProblem.Removed
            return true
        }
        // A family refused (a rollback, a fork, keys that didn't check) lists nothing: its words stay until a check accepts it.
        fun refused(): Boolean {
            val groupId = groupOfFolder(id) ?: return false
            val state = states[groupId]
            if (admits(state)) return false
            model.updateState { it.copy(folders = it.folders - id, ahead = it.ahead - id, loading = it.loading - id) }
            if (problems[id] == null) problems[id] = FamilyProblem.Words(FamilySync.checkWordsOf(state))
            return true
        }
        if (!gate.current(s)) return
        if (removed()) {
            refreshFamilies(force = true, session = s)
            if (!gate.current(s) || removed()) return
        }
        refreshIfStale(id, 180_000, s)
        if (!gate.current(s) || removed() || refused()) return
        model.updateState { it.copy(loading = it.loading + id, failedFolders = it.failedFolders - id) }
        // The folder's family invalidation before listing: a fork, a refusal or a removal that lands while the listing is
        // out wins over what it opened, so its words stay and its rows don't come back.
        val workspace = workspaceOf(id)
        val epoch = workspace?.let(vault::familyEpoch)
        // Listings of one folder overlap (a tick, a pull, a sync's relist): the one begun last is what shows, so an older
        // listing landing late never puts back older rows (and verdicts keyed to the newer ones).
        val listing = listings.incrementAndGet()
        val since = com.hushos.app.ui.drive.DriveState.stamp()
        val result = gate.run(s) { vault.list(id, workspace) } ?: run {
            if (gate.current(s)) model.updateState { it.copy(loading = it.loading - id) }
            return
        }
        if (removed() || refused()) return
        if (listing < (listed[id.lowercase()] ?: 0L)) {
            model.updateState { it.copy(loading = it.loading - id) }
            return
        }
        listed[id.lowercase()] = listing
        if (workspace != null && vault.familyEpoch(workspace) != epoch) {
            model.updateState { it.copy(loading = it.loading - id) }
            return
        }
        result.onSuccess { listed ->
            folders.listed(id, listed.rows, ::workspaceOf)
            problems.remove(id)
            model.updateState { it.with(id, listed, since).copy(loading = it.loading - id, unreachable = false) }
            judge(listed.rows, s)
        }.onFailure { error ->
            error.rethrowIfCancelled()
            model.updateState { it.copy(loading = it.loading - id) }
            when {
                error is NotAuthenticated -> model.lostSession()
                // No answer: rows on screen stay, and without any it is the folder's own Try again, as any folder's.
                FamilySync.transient(error) -> model.updateState { it.copy(unreachable = it.unreachable || FamilySync.unanswered(error), failedFolders = if (it.folders.containsKey(id)) it.failedFolders else it.failedFolders + id) }
                // A family folder's refusal is said in the families' words, never as an empty folder.
                else -> { model.updateState { it.without(mapOf(id to since)) }; problems[id] = FamilyProblem.Words(FamilyWords.error(error)) }
            }
        }
    }

    /* Try again on a family folder that couldn't be opened: the family checked again, then the folder, in one session. */
    fun reopen(folderId: String) = model.familyScope.launch {
        val s = begin() ?: return@launch
        // In no list, or that refused: only another opens it.
        groupOfFolder(folderId)?.let { groupId -> list?.firstOrNull { it.id == groupId } }?.let { refreshFamily(it, session = s) } ?: refreshFamilies(force = true, session = s)
        refreshFolder(folderId, s)
    }

    /* Sign-out, a lost session: nothing of the last account's families stays drawn. */
    fun reset() {
        gate.reset()
        letGo()
        listAsked = null
        // The ended session's pass: nobody waits on it any longer (refreshFamilies), whatever it is still stuck on.
        passRunning?.second?.complete()
        passRunning = null
        listRun?.done?.complete(); listRun = null
        list = null; served = null; listRefused = false; invitation = null; checking = null; listing = null; asked.clear()
        states.clear(); names.clear(); shown.clear(); details.clear(); stopKeys.clear(); plans.clear(); syncing.clear(); refreshed.clear(); problems.clear(); verdicts.reset()
        syncDone.values.forEach { it.complete() }; syncDone.clear(); tagPlacesSeen = emptySet()
        checkedAt.clear(); joining.clear(); syncedAt = 0L; folders = FamilyFolders(); held = null; heldStack = emptyMap(); shownRevision.clear()
        walks.clear(); walking.clear(); walkEnded.clear(); leaving = null; leftFamily = null
        carryReports.clear(); sharingAsk = null; sharedOutside.clear(); outsideErrors.clear(); endAsk = null
        waiting.clear(); invitations.clear(); managedErrors.clear(); managedLoads.clear(); waitingRows.clear(); inviting = null; turningDown = null; cancelling = null
        roleAsk = null; roleBusy = null; standInsOffered = false; lettingIn = null; letInOpening = null
        // The notices went with the session: what is still kept on disk is said again by the next one.
        saidEnds.clear()
        // A removal or deletion under way belongs to the session that ended: never left running, or asked, into the next one.
        removal = null; deletingFolder = null; creatingFolder = null; renamingFolder = null; renamingFamily = null; dueRunning.clear()
        dueSettled.clear(); dueSaid.clear(); accountsChanged.clear(); lettingBackIn = false
    }

    /*
     * The family top folder on screen, as last opened here, kept in memory beside the drive (never saved): a removal or a
     * refusal forgets its row, and a rotation or a fold redraws the folder from this, still saying so, never popping away
     * under the person. One at a time; let go when the folder is left, and at sign-out.
     */
    private var held: Opened? = null
    fun hold(root: Opened) { held = root }
    fun held(workspaceId: String, rootId: String): Opened? =
        held?.takeIf { it.id.equals(rootId, ignoreCase = true) && it.node.workspaceId.equals(workspaceId, ignoreCase = true) }
    fun release(workspaceId: String, rootId: String) { if (held(workspaceId, rootId) != null) { held = null; heldStack = emptyMap() } }

    /*
     * The family folders open below it (BrowseScreen's stack), the same way: a removal or a refusal forgets their rows,
     * and a fold redraws the nested folder from these, with its words (`problems`). In memory only, never saved.
     */
    private var heldStack: Map<String, Opened> = emptyMap()
    fun holdStack(stack: List<Opened>) { heldStack = stack.filter(::isFamilyItem).associateBy { it.node.workspaceId.lowercase() + "|" + it.id.lowercase() } }
    fun heldFolder(workspaceId: String, id: String): Opened? = heldStack[workspaceId.lowercase() + "|" + id.lowercase()]

    /*
     * A redraw's or a write's relist (DriveViewModel): every family folder among `folderIds` goes through refreshFolder
     * (its session, ordering, epoch and refusal guards), never a plain listing merged blindly. The rest, for the drive.
     */
    suspend fun relist(folderIds: Collection<String>): List<String> {
        val (family, plain) = folderIds.partition { isFamilyFolder(it) }
        if (family.isNotEmpty()) {
            val s = begin() ?: return plain
            for (id in family) {
                if (!gate.current(s)) break
                refreshFolder(id, s)
            }
        }
        return plain
    }
}

/*
 * Each family item's verdict, keyed by its row, under its family's trust generation: moved by every family sync, pin or
 * guard change and clear (one family), and by a trust change (all of them). A judgement captured under an older
 * generation never publishes, so an unchanged row can't keep a Verified its family's check took back, or lose a newer
 * warning to an older judgement that finished last.
 */
class FamilyVerdicts(private val groupOfWorkspace: (String) -> String?) {
    data class Trust(val epoch: Long, val generation: Long)

    private val byRow = mutableStateMapOf<String, Pair<NodeView, FamilyVerdict>>()
    private val generations = HashMap<String, Long>()
    private var epoch = 0L
    var moves by androidx.compose.runtime.mutableLongStateOf(0L)
        private set
    /*
     * The exact row the text editor holds (its key and records) and its own verdict: kept apart from the listing's row, so
     * another device's newer version judged meanwhile never takes the mark off the text on screen. Dropped with its family's
     * trust like any other, and judged again then.
     */
    private var held: Pair<String, NodeView>? = null
    private var heldVerdict by androidx.compose.runtime.mutableStateOf<FamilyVerdict?>(null)

    private fun key(item: Opened) = item.node.workspaceId.lowercase() + "|" + item.id

    fun of(item: Opened): FamilyVerdict? = byRow[key(item)]?.takeIf { it.first == item.node }?.second
        ?: heldVerdict?.takeIf { held == key(item) to item.node }

    /* The row the editor shows (null: none): its verdict is kept for it whatever the listing judges since. */
    fun hold(item: Opened?) {
        val next = item?.let { key(it) to it.node }
        if (next == held) return
        held = next
        heldVerdict = null
    }

    fun capture(groupId: String): Trust = Trust(epoch, generations[groupId] ?: 0L)

    /* A family's trust moved (null: every family's): its verdicts are dropped and judgements begun before it never land. */
    fun moved(groupId: String?) {
        moves++
        if (groupId == null) epoch++ else generations[groupId] = (generations[groupId] ?: 0L) + 1
        byRow.keys.filter { groupId == null || groupOfWorkspace(it.substringBefore('|')) == groupId }.forEach { byRow.remove(it) }
        held?.let { (key, _) -> if (groupId == null || groupOfWorkspace(key.substringBefore('|')) == groupId) heldVerdict = null }
    }

    /*
     * Publishes a judgement begun under `trust`; false, and nothing changed, when the family's trust moved since. A row's
     * judgement for an older version than the one held (two listings overlapping) is dropped: the newer one stands.
     */
    fun publish(groupId: String, trust: Trust, judged: List<Pair<Opened, FamilyVerdict>>): Boolean {
        if (trust != capture(groupId)) return false
        for ((item, verdict) in judged) {
            // The editor's own row keeps its verdict, older than the listing's or not.
            if (held == key(item) to item.node) heldVerdict = verdict
            val newest = byRow[key(item)]?.first
            if (newest != null && item.node.olderThan(newest)) continue
            byRow[key(item)] = item.node to verdict
        }
        return true
    }


    fun reset() {
        epoch++
        moves++
        byRow.clear()
        held = null
        heldVerdict = null
    }
}

/*
 * Family work belongs to the session it began in (the vault it read through): an answer, or a failure, that lands after a
 * sign-out, an account switch or a new session is dropped before it touches anything, so the next account never sees
 * the last one's families and a late "signed out" never signs it out. The session is captured once (`begin`) at an
 * operation's outermost entry and checked at every step: a request never starts for a session that has ended, and its
 * answer is returned only while that session is still the current one. Reset cancels what is in flight too.
 */
class SessionToken<S : Any> internal constructor(val generation: Long, val owner: S, internal val job: kotlinx.coroutines.Job)

class SessionGate<S : Any>(private val session: () -> S?) {
    @Volatile private var generation = 0L
    private var work = kotlinx.coroutines.SupervisorJob()

    fun reset() = synchronized(this) {
        generation++
        work.cancel()
        work = kotlinx.coroutines.SupervisorJob()
    }

    /* The session now, as a token every later step checks; null when there is none. */
    fun begin(): SessionToken<S>? = synchronized(this) { session()?.let { SessionToken(generation, it, work) } }

    fun current(token: SessionToken<S>): Boolean = synchronized(this) { token.generation == generation } && session() === token.owner

    /* The block off the main thread for the token's session, or null when that session ended or changed, before or meanwhile. */
    suspend fun <T> run(token: SessionToken<S>, block: () -> T): Result<T>? {
        if (!current(token)) return null
        val result = try {
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO + token.job) { runCatching(block) }
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            // Our own cancellation (a reset) drops the answer; the caller's own is passed on.
            kotlinx.coroutines.currentCoroutineContext().let { if (it[kotlinx.coroutines.Job]?.isActive == false) throw cancelled }
            return null
        }
        return result.takeIf { current(token) }
    }
}

/*
 * Whether Info's item is out of this account's reach: a family folder's item while its family stands (accepted, not yet
 * checked, or no answer) is in reach, and out only once the server said this account was removed; anything else outside
 * this account's own workspace only while the shares just listed hold it.
 */
fun outOfReach(workspaceId: String, own: String?, shares: List<String>?, family: Boolean, familyState: com.hushos.app.data.families.FamilyState?): Boolean {
    if (own == null) return false
    if (family) return familyState == com.hushos.app.data.families.FamilyState.Wiped
    val listed = shares ?: return false
    return workspaceId != own && workspaceId !in listed
}

/*
 * What search looks through: this drive's rows and the family rows listed this session, each once (the lists key rows by
 * id). A listed row of a family folder with an index (`indexed`, lowercase workspaces) is left to the index, which `base`
 * carries: a listing kept from earlier would bring back a file someone has since deleted or trashed.
 */
fun searchableRows(base: List<Opened>, folders: Map<String, List<Opened>>, indexed: Set<String> = emptySet(), family: (Opened) -> Boolean): List<Opened> =
    (base + folders.values.flatten().filter { family(it) && it.node.workspaceId.lowercase() !in indexed }).distinctBy { it.id }

/*
 * How long a run waits before this screen walks it again after its walk ended (the web's backoffDelay): 30 s, twice as long
 * each time, never more than ten minutes.
 */
fun walkWait(attempts: Int): Long = minOf(10 * 60_000L, 30_000L * (1L shl (attempts - 1).coerceIn(0, 10)))

/* Why a walk stopped, said as the family page says it. */
fun walkWords(error: Throwable): String = when (error) {
    is com.hushos.app.data.families.WalkStopped -> error.message ?: "The rotation could not finish. Try again."
    is com.hushos.app.data.drive.ApiError -> error.message ?: "The rotation could not finish. Try again."
    else -> FamilyWords.error(error)
}

/*
 * Where a tapped "waiting to join" notice lands (the web's deep link, which carries the event's family): a family the account
 * is in. Let them in opens only when that is the notice's own family; a notice for a family it isn't in (left since, or
 * from an earlier one) lands on the family it is in, or on Account when it is in none, the person named ignored. Route 2
 * not read (no answer): the notice's family, where Let them in still waits for this account to manage it (openLetIn).
 */
data class NoticeLanding(val groupId: String?, val letIn: Boolean)

fun noticeLanding(list: List<GroupSummary>?, groupId: String): NoticeLanding {
    if (list == null) return NoticeLanding(groupId, true)
    val active = list.filter { it.state == "active" }
    if (active.any { it.id.equals(groupId, ignoreCase = true) }) return NoticeLanding(groupId.lowercase(), true)
    return NoticeLanding(active.firstOrNull()?.id, false)
}

/* What a Let them in that landed says: in, and (their invitation gave it) that they manage the family now. */
fun letInWords(first: String, family: String, manages: Boolean): String =
    if (manages) "$first is in $family. $first manages the family." else "$first is in $family"

/* Why an invitation wasn't sent, in the web's words (invite-dialog.tsx, copy.ts). */
fun inviteWords(error: Throwable): String {
    val refused = error as? com.hushos.app.data.families.GroupsApiError ?: return FamilyWords.error(error)
    return when (refused.code) {
        "invalid" -> "Enter their whole email address, like them@example.com."
        "exists" -> "That address already has an open invitation."
        "already-member" -> "That person is already in the family."
        "rate-limited" -> refused.message ?: refused.words
        else -> if (refused.status == 409 || refused.status == 402) refused.message ?: refused.words else refused.words
    }
}

/* How old a families pass may be at the live sync's minute tick: under the minute, so a pass stamped at its end never skips a tick. */
const val FAMILY_TICK_AGE_MS = 45_000L

/* How long after due work landed or was refused a family's checks leave what the server still says is due (FamiliesModel.finishDue). */
private const val DUE_AGAIN_MS = 30_000L
/* How long a tag write's catch-up waits for a family check already out before checking again anyway. */
const val CATCH_UP_WAIT_MS = 60_000L

/* Whether route 2 is asked again: forced, never listed, or the last pass older than `maxAgeMs`. */
fun familiesDue(now: Long, syncedAt: Long, listed: Boolean, force: Boolean, maxAgeMs: Long): Boolean = force || !listed || now - syncedAt >= maxAgeMs
