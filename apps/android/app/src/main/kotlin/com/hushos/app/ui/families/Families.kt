package com.hushos.app.ui.families

import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.height
import com.hushos.app.ui.account.SettingsGroup
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.LocalFootBars
import com.hushos.app.ui.NameField
import com.hushos.app.ui.AddButton
import com.hushos.app.ui.WordBadge
import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.key
import androidx.compose.material3.Tab
import androidx.compose.material3.PrimaryScrollableTabRow
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.Group
import com.hushos.app.ui.account.SettingsRow
import com.hushos.app.ui.account.settingsRow
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.families.FamilyFork
import com.hushos.app.data.families.FamilyMemberRef
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.FamilyView
import com.hushos.app.data.families.MemberStanding
import com.hushos.app.data.families.checkedFamilyWith
import com.hushos.app.data.trust.firstNameOf
import com.hushos.app.data.families.memberStandings
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.drive.BrowseScreen
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.Mark
import com.hushos.app.ui.sharing.ContactStep
import com.hushos.app.ui.sharing.PersonAvatar
import com.hushos.app.ui.sharing.TechnicalDetails
import com.hushos.app.ui.sharing.VerifiedLabel
import com.hushos.core.shownName
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

/*
 * Families on the phone (docs/groups-mobile-plan.md, Android 1, 3 and 5's members; iOS's Families.swift): a row per family
 * in Settings, the family's page (the hard warning, Couldn't check, a removal, over its folders, people, sharing, and plan
 * and storage), and each family folder as the Files list, read only. Every family
 * is checked on this phone first (FamilySync); the words are the web's.
 */

/* Where Files and Account go in a family, by value in one place (each one's `familyRoute`): its page at its folders or its people, or one of its folders opened. */
sealed interface FamilyRoute {
    val groupId: String
    data class Folders(override val groupId: String) : FamilyRoute
    data class People(override val groupId: String) : FamilyRoute
    /* A family's top folder, by its workspace too: a personal or shared row with the same id never stands in for it. */
    data class Folder(override val groupId: String, val rootId: String, val workspaceId: String? = null) : FamilyRoute

    fun save(): String = when (this) {
        is Folders -> "folders:$groupId"
        is People -> "people:$groupId"
        is Folder -> "folder:$groupId:$rootId:${workspaceId.orEmpty()}"
    }

    companion object {
        fun of(saved: String?): FamilyRoute? = saved?.split(':')?.let { parts ->
            when {
                parts.size == 2 && parts[0] == "folders" -> Folders(parts[1])
                parts.size == 2 && parts[0] == "people" -> People(parts[1])
                parts.size == 3 && parts[0] == "folder" -> Folder(parts[1], parts[2])
                parts.size == 4 && parts[0] == "folder" -> Folder(parts[1], parts[2], parts[3].ifEmpty { null })
                else -> null
            }
        }
    }
}

/*
 * The family in Files, above the folders of this person's own (the web's sidebar has it under My files): its avatar and
 * name, and how many people wait to be let in for those who manage it. It is a place, not an item: no menu, never sorted,
 * filtered or picked.
 */
@Composable
fun FamilyPlaceRow(model: DriveViewModel, family: com.hushos.app.data.families.GroupSummary, enabled: Boolean, open: () -> Unit) {
    val alpine = Alpine.colors
    val waiting = model.families.waitingIn(family.id)
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = enabled, onClick = open)
        .then(if (enabled) Modifier else Modifier.alpha(0.5f)).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        PersonAvatar(family.name, family.id, 36.dp)
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
            Text(family.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (family.state == "accepted") Text("Waiting to join", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1)
        }
        FamilyStateLabel(model, family.id)
        if (waiting > 0) Box(Modifier.padding(start = AlpineSpace.S2).defaultMinSize(minWidth = 24.dp, minHeight = 24.dp).background(alpine.tint, CircleShape)
            .padding(horizontal = 7.dp).clearAndSetSemantics { contentDescription = "$waiting waiting for you" }, contentAlignment = Alignment.Center) {
            Text(waiting.toString(), style = MaterialTheme.typography.labelMedium, color = alpine.onTint)
        }
        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
    }
}

/* What this phone's check of a family found, when it is out of the ordinary. */
@Composable
private fun FamilyStateLabel(model: DriveViewModel, groupId: String) {
    when (model.families.states[groupId]) {
        is FamilyState.Fork -> StateLabel("Shown differently")
        is FamilyState.Failed -> StateLabel("Couldn’t check")
        else -> {}
    }
}

/*
 * Settings' family rows: one per family, opening its people, with what this person is in it. Somebody in none is told
 * where one is made, with nothing to press; no row on a server without families, or before it answered.
 */
@Composable
internal fun FamilySettingsRows(model: DriveViewModel, open: (String) -> Unit) {
    val alpine = Alpine.colors
    val list = model.families.list.orEmpty()
    for (family in list) {
        Row(Modifier.settingsRow(Modifier.clickable { open(family.id) }), verticalAlignment = Alignment.CenterVertically) {
            PersonAvatar(family.name, family.id, 24.dp)
            FlowRow(Modifier.weight(1f).padding(start = AlpineSpace.S4), horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.CenterVertically) {
                Text(family.name, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(end = AlpineSpace.S3))
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    FamilyStateLabel(model, family.id)
                    Text(if (family.state == "accepted") "Waiting to join" else FamilySync.rolesLine(family.roles), style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
                }
            }
            Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
        }
    }
    if (list.isEmpty() && model.families.served == true) SettingsRow("Family", icon = Icons.Outlined.Group, note = "Made on the web")
}

/* A status in words on its soft fill: never colour alone. */
@Composable
private fun StateLabel(text: String) {
    val alpine = Alpine.colors
    Text(text, style = MaterialTheme.typography.labelSmall, color = alpine.warning, maxLines = 1,
        modifier = Modifier.background(alpine.warningSoft, RoundedCornerShape(4.dp)).padding(horizontal = 6.dp, vertical = 1.dp))
}

/* The family page's parts, as the web's tabs. */
enum class FamilyPart(val title: String) { FOLDERS("Folders"), PEOPLE("People"), SHARING("Sharing"), PLAN("Plan and storage") }

/*
 * One family, one page in four parts: Folders, People, Sharing, and Plan and storage where there is something in it. Files
 * opens it on its folders, Settings on its people (`part`). What this phone's check of the family found (the hard warning,
 * Couldn't check, a removal, what is being finished) stands over every part. The part's one way to add is the button at the
 * foot, and the bar's menu has Rename family, Technical details and Leave family. While not let in (or let in with nothing on
 * this phone or account checking the family yet) the join takes the page's place, as the web's page redirects there.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun FamilyPage(model: DriveViewModel, groupId: String, part: FamilyPart, onLeft: () -> Unit, openFolder: (com.hushos.app.data.drive.NodeView) -> Unit = {}, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val families = model.families
    val name = families.name(groupId)
    val summary = families.list?.firstOrNull { it.id == groupId }
    val state = families.states[groupId]
    val view: FamilyView? = (state as? FamilyState.Accepted)?.view
        // No answer: what was accepted last is still what this phone holds open, read only.
        ?: (state as? FamilyState.Failed)?.takeIf { it.transient }?.let { families.shown[groupId] }
    val joining = state == FamilyState.Waiting || state == FamilyState.Unchecked || (state == null && summary?.state == "accepted")
    var waitTitle by remember { mutableStateOf<String?>(null) }
    // The part asked for last; `showing`, below, is what the page can show of it.
    var asked by rememberSaveable(groupId, part) { mutableStateOf(part) }
    var technical by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    BackHandler(onBack = onBack)
    LaunchedEffect(groupId) {
        val session = families.begin() ?: return@LaunchedEffect
        if (families.list == null) families.refreshFamilies(session = session) else summary?.let { families.refreshFamily(it, session = session) }
    }
    val me = model.currentVault?.api?.session?.userId.orEmpty()
    val named = families.details[groupId]?.members.orEmpty().filter { it.state == "active" }
    fun served(id: String) = named.firstOrNull { it.userId.equals(id, ignoreCase = true) }
    val organizer = view?.members?.firstOrNull { "billing" in it.roles && !it.userId.equals(me, ignoreCase = true) }?.let { served(it.userId) }?.let { firstNameOf(it.name) }
    // Who this person checked, on this phone (3.8): read again after every finished check of the family and every trust change.
    var standings by remember { mutableStateOf<Map<String, MemberStanding>?>(null) }
    // It couldn't be read here: said on each row, where no label would now look like "not verified".
    var unread by remember { mutableStateOf(false) }
    var checkedWith by remember { mutableStateOf<String?>(null) }
    // Observed, not read once: a trust change must start the read again. Derived, so other state changes
    // (transfer progress) don't recompose the page.
    val drive = model.state.collectAsStateWithLifecycle()
    val trust by remember { derivedStateOf { drive.value.trust } }
    LaunchedEffect(view?.rosterDigest, families.refreshed[groupId], trust) {
        // Read for the session the page began in: what lands after a sign-out or a switch is dropped, never drawn.
        val session = families.begin() ?: return@LaunchedEffect
        val read = view?.let { shown -> families.run(session) { it.memberStandings(shown) } ?: return@LaunchedEffect }
        read?.exceptionOrNull()?.let {
            it.rethrowIfCancelled()
            if (it is NotAuthenticated) { model.lostSession(); return@LaunchedEffect }
        }
        val with = families.run(session) { it.checkedFamilyWith(groupId) } ?: return@LaunchedEffect
        standings = read?.getOrNull()
        unread = read?.isFailure == true
        checkedWith = with.getOrNull()
    }
    /*
     * Check it's {first}, from a row: an account that changed, or a family check over keys that changed since, takes their
     * own twelve words (6.10); otherwise the family check.
     */
    fun startCheck(ref: FamilyMemberRef, standing: MemberStanding?) {
        if (personalCheck(ref.userId, standing, checkedWith)) model.contactStep = ContactStep.Check(ref.email, ref.name, resolved = { pin -> families.checkedBack(groupId, ref, pin) })
        else if (summary != null) families.checking = MemberCheck(summary, ref, served(me)?.name?.let(::firstNameOf) ?: "you", organizer)
    }
    // A manager's page: what the outbox kept sent again, who waits and the open invitations read, at each open.
    val manages = families.manages(groupId)
    LaunchedEffect(groupId, manages, view?.rosterDigest) {
        val session = families.begin() ?: return@LaunchedEffect
        // Anyone else's: what a manager demoted since kept is let go of or said. A tapped notice's
        // Let them in for a family this account doesn't manage (as route 2 lists it) is let go of.
        if (!manages) {
            if (families.list != null) families.dropOpening(groupId)
            return@LaunchedEffect families.letGoOfRemovals(groupId, session)
        }
        families.loadManaged(groupId, session)
    }
    LaunchedEffect(groupId, manages) { if (manages) families.begin()?.let { families.noteStandIns(it) } }
    val active = summary?.state == "active" && state != FamilyState.Wiped
    // The plan, with this account's own figures for what is free: again after every finished check of the family.
    LaunchedEffect(groupId, active, families.refreshed[groupId]) {
        if (active) families.loadPlan(groupId, families.begin() ?: return@LaunchedEffect)
    }
    // Who is in the family, read here even when its check didn't accept it (a fork, a failed check after a cold start), so the
    // menu says up front what the server would refuse.
    val unloaded = active && state != null && families.details[groupId] == null
    LaunchedEffect(groupId, unloaded, families.refreshed[groupId]) {
        if (unloaded) families.loadMembers(groupId, families.begin() ?: return@LaunchedEffect)
    }
    // A tapped "waiting to join" notice, with the page already open at another part.
    LaunchedEffect(families.letInOpening) { if (families.letInOpening?.groupId.equals(groupId, ignoreCase = true)) asked = FamilyPart.PEOPLE }
    val plan = FamilyPlanShown.of(families.plans[groupId]) { read ->
        read.plan?.let { FamilyPlanLines.of(it, groupId, me, summary?.roles.orEmpty(), families.details[groupId]?.members, families.details[groupId]?.seats, read.allowance) }
    }
    // One of its folders, which answers for how long all of them keep versions; a manager's to see.
    // One this phone may write to, if there is any: a change goes through that folder's own gate.
    val keepsIn = view?.areas?.takeIf { manages && !joining }?.let { areas -> (areas.firstOrNull { families.writable(it.workspaceId) } ?: areas.firstOrNull())?.workspaceId }
    val times by remember { derivedStateOf { drive.value.versionTimes } }
    LaunchedEffect(keepsIn, families.refreshed[groupId]) { keepsIn?.let { model.refreshVersionTime(it) } }
    val parts = FamilyPart.entries.filter { it != FamilyPart.PLAN || plan != FamilyPlanShown.Nothing || keepsIn?.let { at -> times[at] }?.shows == true }
    val showing = asked.takeIf { it in parts } ?: FamilyPart.FOLDERS
    families.inviting?.takeIf { it.groupId == groupId }?.let { InviteDialog(model, it) }
    families.turningDown?.takeIf { it.first == groupId }?.let { (_, person) -> TurnDownDialog(model, groupId, person, name) }
    families.cancelling?.takeIf { it.first == groupId }?.let { (_, invitation) -> CancelInvitationDialog(model, groupId, invitation) }
    families.roleAsk?.takeIf { it.groupId == groupId }?.let { RoleConfirmDialog(model, it, name) }
    // Let them in, asked once its invitation was checked (a row's press, or a tapped notice's).
    families.lettingIn?.takeIf { it.groupId == groupId && (it.roles != null || it.failed) }?.let { LetInDialog(model, it, name) }
    // Remove from family and Delete family folder live in the model too: a removal runs on whatever the page shows.
    families.removal?.takeIf { it.groupId == groupId }?.let { RemoveDialog(model, it, name) }
    families.deletingFolder?.takeIf { it.groupId == groupId }?.let { DeleteFolderDialog(model, it, name) }
    families.creatingFolder?.takeIf { it.groupId == groupId }?.let { NewFolderDialog(model, it, name) }
    families.renamingFolder?.takeIf { it.groupId == groupId }?.let { RenameFolderDialog(model, it) }
    // The leave dialog lives in the model: redrawn as it was after a rotation or a fold, whatever the page shows below it.
    families.leaving?.takeIf { it.groupId == groupId }?.let { LeaveDialog(model, it, name) }
    // A leave that landed: the page moves on, once, whichever composition is on screen when it lands.
    LaunchedEffect(families.leftFamily) {
        if (families.leftFamily == groupId) {
            families.leftFamily = null
            onLeft()
        }
    }
    families.renamingFamily?.takeIf { it.groupId == groupId }?.let { RenameFamilyDialog(model, it) }
    if (technical && view != null) TechnicalDialog(view) { technical = false }
    val adds = !joining && manages && view != null
    Scaffold(contentWindowInsets = WindowInsets(0), containerColor = alpine.ground, topBar = {
        Column {
            DestinationBar(if (joining) waitTitle ?: "Join $name" else name, onBack = onBack) {
                if (!joining && (active || view != null)) PageMenu(name,
                    rename = if (adds) ({ families.askRenameFamily(groupId, name) }) else null,
                    technical = if (view != null) ({ technical = true }) else null,
                    leave = if (active) ({ families.askLeave(groupId) }) else null,
                    // The server's own rule, on the member list it sent. Not before that list is here: the dialog couldn't say
                    // that the last one out ends the family.
                    leavable = families.details[groupId] != null,
                    cantLeave = families.details[groupId]?.members?.let { FamilySync.leaveBlocker(me, it) })
            }
            if (!joining && view != null) PrimaryScrollableTabRow(selectedTabIndex = parts.indexOf(showing), containerColor = alpine.ground, contentColor = alpine.primary, edgePadding = AlpineSpace.S1,
                divider = { HorizontalDivider(color = alpine.rule) }) {
                for (each in parts) Tab(selected = each == showing, onClick = { asked = each }, selectedContentColor = alpine.primary, unselectedContentColor = alpine.inkMuted,
                    text = { Text(each.title, maxLines = 1) })
            }
        }
    }, floatingActionButton = {
        if (adds) when (showing) {
            FamilyPart.FOLDERS -> AddButton("New family folder", Icons.Outlined.CreateNewFolder) { families.askNewFolder(groupId) }
            FamilyPart.PEOPLE -> AddButton("Invite someone", Icons.Outlined.PersonAdd) { families.askInvite(groupId) }
            else -> {}
        }
    }) { padding ->
        PullToRefreshBox(isRefreshing = families.syncing[groupId] == true, onRefresh = { scope.launch { families.refreshPage(groupId) } }, modifier = Modifier.padding(padding).fillMaxSize()) {
            // Each part keeps its own place in its list, also while another is shown.
            val places = FamilyPart.entries.map { key(it) { rememberScrollState() } }
            Column(Modifier.fillMaxSize().verticalScroll(places[showing.ordinal]).padding(top = AlpineSpace.S2, bottom = 88.dp + LocalFootBars.current)) {
                when {
                    joining -> JoinContent(model, groupId, name, title = { waitTitle = it }, onJoined = {})
                    view != null -> {
                        Alerts(model, groupId, name, state, organizer)
                        // Someone left (or their account went) and isn't marked left yet: a manager's phone finishes it.
                        if (manages) families.details[groupId]?.due?.markLeft?.takeIf { it.isNotEmpty() }?.let { gone ->
                            // Named as route 3 names them, whatever their state now (they left): the web's firstNames.
                            val everyone = families.details[groupId]?.members.orEmpty()
                            val who = gone.map { id -> everyone.firstOrNull { it.userId.equals(id, ignoreCase = true) }?.name?.let(::firstNameOf) ?: "Someone" }
                            Notice("${namesInWords(who)} left the family. A manager must finish that before anyone joins or roles change.",
                                if (families.dueRunning[groupId] == true) "HushOS is finishing it on this device now."
                                else "HushOS tries again by itself.")
                        }
                        if (manages) AccountsChanged(model, groupId, view.members.filter { member -> families.accountsChanged[groupId]?.contains(member.userId.lowercase()) == true && !member.userId.equals(me, ignoreCase = true) }
                            .mapNotNull { member -> served(member.userId)?.let { who -> FamilyMemberRef(member.userId, who.email ?: return@let null, who.name) } })
                        KeyChanges(model, groupId, view)
                        // What a key change did with the folders' shares and links, for the managers to look over.
                        if (manages) for ((_, report) in families.carryReports.filterValues { it.first == groupId }) {
                            Info("Shared outside the family", carryReportLines(report.second))
                        }
                        when (showing) {
                            FamilyPart.FOLDERS -> {
                                Spacer(Modifier.height(AlpineSpace.S2))
                                if (manages) WaitingNotice(families.waiting[groupId].orEmpty().filter { !it.inFamily }) { asked = FamilyPart.PEOPLE }
                                Folders(model, view, openFolder, delete = if (manages) { area -> families.askDeleteFolder(groupId, area.workspaceId, area.name ?: "Family folder") } else null,
                                    rename = if (manages) { area, root, name -> families.askRenameFolder(groupId, area.workspaceId, root.id, name) } else null,
                                    writable = families::writable)
                            }
                            FamilyPart.PEOPLE -> {
                                // Who waits to be let in (6.8).
                                if (manages) { ManagedError(model, groupId); Waiting(model, groupId) }
                                // A handover left half done (billing given, not yet let go of here): the page offers its last step.
                                if (manages) com.hushos.app.data.families.handoverToFinish(view, me)?.let { other ->
                                    served(other)?.let { who -> FinishHandover(model, groupId, FamilyMemberRef(other, who.email.orEmpty(), who.name)) }
                                }
                                val iAmOrganizer = view.members.any { it.userId.equals(me, ignoreCase = true) && "billing" in it.roles }
                                SettingsGroup("Members") {
                                    // The organizer first, then everyone in the list's own order, as on the web.
                                    for (member in view.members.sortedBy { "billing" !in it.roles }) key(member.userId) {
                                        val who = served(member.userId)
                                        val you = member.userId.equals(me, ignoreCase = true)
                                        val standing = families.standing(groupId, member.userId, standings?.get(member.userId.lowercase()))
                                        val ref = FamilyMemberRef(member.userId, who?.email.orEmpty(), who?.name ?: "Someone")
                                        val takesOver = families.details[groupId]?.takeover?.takeIf { it.userId.equals(member.userId, ignoreCase = true) }?.ready
                                        // A manager's role changes (the web's MemberList menu): managing the family, and the handover.
                                        // Confirmed once each, never after a check first (the manager rule was dropped 2026-12-01).
                                        val roles = if (!manages || you || who == null) emptyList() else buildList {
                                            if ("members" in member.roles) add("Stop them managing the family" to { families.askRole(RoleAsk(groupId, ref, RoleKind.STOP)) })
                                            else add("Let them manage the family" to { families.askRole(RoleAsk(groupId, ref, RoleKind.MANAGE)) })
                                            standInItem(families, groupId, view, member, ref) { id -> served(id)?.let { FamilyMemberRef(id, it.email.orEmpty(), it.name) } }?.let(::add)
                                            // Not while a handover is left half done: Finish handing over is the way on from there.
                                            if (iAmOrganizer && "billing" !in member.roles && com.hushos.app.data.families.handoverToFinish(view, me) == null)
                                                add("Make them the organizer" to { families.askRole(RoleAsk(groupId, ref, RoleKind.ORGANIZER)) })
                                            // The app ends it by itself as a manager opens it: this is for one that got no answer.
                                            if (takesOver != null && families.stopKeys[groupId] == com.hushos.app.data.families.OwnKeys.HELD)
                                                add("Stop the takeover" to { families.stopTakeover(groupId, ref) })
                                        }
                                        // Last on a manager's menu (the web's MemberList): Remove from family, or why it can't be done yet.
                                        val remove = if (!manages || you || who == null) null
                                            else RemoveItem(removeBlocker(member.userId, firstNameOf(who.name), named)) { families.askRemove(groupId, ref, member) }
                                        MemberRow(who?.name ?: "Someone", who?.email, member.userId, FamilySync.rolesLine(member.roles), you, standing, unread, roles,
                                            standIn = view.standIn.equals(member.userId, ignoreCase = true), takesOver = takesOver, busy = families.roleBusy != null, remove = remove) { startCheck(ref, standing) }
                                    }
                                }
                                if (manages) Invitations(model, groupId)
                            }
                            FamilyPart.SHARING -> {
                                Spacer(Modifier.height(AlpineSpace.S2))
                                SharingSetting(model, groupId, view, manages)
                                if (manages) SharedOutside(model, groupId, view)
                            }
                            FamilyPart.PLAN -> {
                                Spacer(Modifier.height(AlpineSpace.S2))
                                FamilyPlanPart(plan) { scope.launch { families.begin()?.let { families.loadPlan(groupId, it) } } }
                                keepsIn?.let { com.hushos.app.ui.account.KeepVersions(model, drive.value, it, mayWrite = families.writable(it)) }
                            }
                        }
                    }
                    else -> {
                        Alerts(model, groupId, name, state, organizer)
                        if (state == null || families.syncing[groupId] == true) Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { LoadingIndicator() }
                    }
                }
            }
        }
    }
}

/*
 * "Sam’s account changed" on the family page (the web's ChangedMembers): one notice for everybody it happened to, since every
 * folder's new keys go to every member. Continue lets them all back in; Check it’s Sam stays in their row's menu.
 */
@Composable
private fun AccountsChanged(model: DriveViewModel, groupId: String, people: List<FamilyMemberRef>) {
    if (people.isEmpty()) return
    val firsts = people.map { shownFirst(it.name) }
    Notice(if (people.size == 1) "${firsts[0]}’s account changed" else "${namesInWords(firsts.map { "$it’s" })} accounts changed",
        "This happens when someone starts their account over. Continue to give ${namesInWords(firsts)} the family folders again.") {
        val busy = model.families.lettingBackIn
        TextButton(onClick = { model.families.letBackIn(groupId, people) }, enabled = !busy) { Text(if (busy) "Continuing…" else "Continue") }
    }
}

/*
 * What is done to the family itself: Rename family for those who manage it, Technical details, and Leave family, held back
 * with the reason when the member list already shows the server would refuse it (the organizer, the last manager). A family
 * this phone couldn't check, or found shown differently, can still be left, as on the web.
 */
@Composable
private fun PageMenu(name: String, rename: (() -> Unit)?, technical: (() -> Unit)?, leave: (() -> Unit)?, leavable: Boolean, cantLeave: String?) {
    val alpine = Alpine.colors
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) { Icon(Icons.Outlined.MoreVert, "More for $name", tint = alpine.inkMuted) }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
            rename?.let { DropdownMenuItem(text = { Text("Rename family") }, onClick = { open = false; it() }) }
            technical?.let { DropdownMenuItem(text = { Text("Technical details") }, onClick = { open = false; it() }) }
            leave?.let {
                DropdownMenuItem(text = { WithReason("Leave family", cantLeave, leavable && cantLeave == null) }, enabled = leavable && cantLeave == null, onClick = { open = false; it() })
            }
        }
    }
}

/* A menu's action that takes something away, or, off, why it can't be done yet under it. */
@Composable
private fun WithReason(action: String, reason: String?, enabled: Boolean) {
    val alpine = Alpine.colors
    Column(if (reason != null) Modifier.padding(vertical = AlpineSpace.S1) else Modifier) {
        Text(action, color = if (enabled) alpine.danger else alpine.inkMuted)
        reason?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted) }
    }
}

/*
 * Key changes on the family page (the web's KeyChangeNotice): while route 25 says a folder's keys are being replaced (a
 * removal's, a departure's), how far this phone's walk has got; and a walk that stopped, with why and when it is tried
 * again. Everything in the folders stays readable meanwhile, and an upload to a folder waits until its new keys reach it
 * (FamilyUploads.waitingOutKeyChanges), as the web's notice says.
 */
@Composable
private fun KeyChanges(model: DriveViewModel, groupId: String, view: FamilyView) {
    val running = view.areas.filter { it.rotating }
    val walks = model.families.walks.filterValues { it.groupId == groupId }
    fun nameOf(workspaceId: String) = view.areas.firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) }?.name ?: "A family folder"
    if (running.isNotEmpty()) {
        val done = walks.values.sumOf { it.done }
        val what = if (running.size == 1) "${nameOf(running[0].workspaceId)} is getting new keys." else "${running.size} folders are getting new keys."
        val progress = if (done > 0) " $done ${if (done == 1) "item" else "items"} done so far." else ""
        // Items with a share or link wait for the folder's list: said with the walk, as what comes next.
        val waiting = walks.entries.sortedBy { it.key }.firstNotNullOfOrNull { it.value.waiting }?.let { " $it" } ?: ""
        Info("Replacing keys in the family folders", "$what$progress You can still open everything; uploads wait until it’s done.$waiting")
    }
    for ((workspaceId, walk) in walks) {
        val error = walk.error ?: continue
        // Nothing is promised where only an update helps.
        Notice("Replacing keys in ${nameOf(workspaceId)} stopped", if (error == com.hushos.app.data.families.WALK_OUTDATED) error else "$error HushOS tries again by itself.")
    }
}

/* What the family's count in Files stands for, said where the page opens: who waits, and People, where they are let in. */
@Composable
private fun WaitingNotice(people: List<com.hushos.app.data.families.PendingPerson>, open: () -> Unit) {
    val first = people.firstOrNull() ?: return
    if (people.size == 1) SettingsGroup { SettingsRow("${com.hushos.app.data.trust.lineName(first.name, first.email) ?: "Someone"} is waiting to join", leading = { PersonAvatar(first.name, first.userId, 36.dp) }, onClick = open) }
    else SettingsGroup { SettingsRow("${people.size} people are waiting to join", icon = Icons.Outlined.Group, onClick = open) }
}

/* A notice in the calm colours, for what is under way rather than wrong (the web's info alert). */
@Composable
private fun Info(title: String, body: String) {
    val alpine = Alpine.colors
    Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2).background(alpine.tint, RoundedCornerShape(12.dp)).padding(AlpineSpace.S4),
        verticalArrangement = Arrangement.spacedBy(AlpineSpace.S1)) {
        Text(title, style = MaterialTheme.typography.titleSmall, color = alpine.ink)
        Text(body, style = MaterialTheme.typography.bodyMedium, color = alpine.ink)
    }
}

/*
 * Leaving (route 20, the web's LeaveDialog): asked once, then this phone forgets the family. The server stays the judge: its
 * refusal shows here, and lapsed plans it names are said and confirmed by id. Drawn by the family page from the model's
 * LeaveAsk (so a rotation or a fold redraws it with its request, plans and words), never from the screen's own state.
 */
@Composable
private fun LeaveDialog(model: DriveViewModel, ask: LeaveAsk, family: String) {
    val alpine = Alpine.colors
    val families = model.families
    // What this phone keeps of the family goes with it, as sign-out says of everything kept.
    val context = androidx.compose.ui.platform.LocalContext.current
    val kept = remember(ask.groupId) { com.hushos.app.data.drive.Offline.keepsOf(context, ask.groupId) }
    val alone = families.details[ask.groupId]?.members?.count { it.state == "active" } == 1
    val busy = ask.busy
    val plans = ask.plans
    // What was sent through links into its folders and isn't added yet.
    // Only where the family ends with them: it, its folders and what waits in those stay while somebody else is in it. Refused for
    // what waits, they are its last one, whatever this phone knew.
    val ends = alone || ask.again != null
    val loss = com.hushos.app.ui.sharing.rememberLoss(ask.groupId to ends, ask.again) { if (ends) model.addLinks.lossOfFamily(ask.groupId) else com.hushos.app.ui.sharing.WaitingLoss.NONE }
    // While it is being asked only: a count that can't be had doesn't keep them here, since the server says it as it refuses.
    val ready = !busy && loss.loss != null
    val error = ask.error
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissLeave() },
        title = { Text("Leave $family?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                Text(if (ends) "Nobody else is in $family, so leaving ends it. You lose the family folders, not your own files."
                    else "You’ll lose the family folders. Your own files stay yours.")
                if (kept) Text("Files from $family kept on this phone are removed.")
                com.hushos.app.ui.sharing.LossLine(loss, families = true)
                if (plans.isNotEmpty()) Text(com.hushos.app.data.families.FamilyLapsedPlan.endsWhenYouLeave(family, plans))
                error?.let { Text(it, color = alpine.danger) }
            }
        },
        confirmButton = { TextButton(onClick = { families.confirmLeave(family, if (loss.known) loss.told else null) }, enabled = ready) {
            Text(if (busy) "Leaving" else if (ask.again != null && loss.known) "Turn off links and leave" else "Leave family", color = if (ready) alpine.danger else alpine.inkMuted)
        } },
        dismissButton = { TextButton(onClick = { families.dismissLeave() }, enabled = !busy) { Text("Cancel") } },
    )
}

/* Who waits or the invitations didn't load: why, with Try again; the rows last read stay below. */
@Composable
private fun ManagedError(model: DriveViewModel, groupId: String) {
    val words = model.families.managedErrors[groupId] ?: return
    val scope = rememberCoroutineScope()
    Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        Text(words, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.danger, modifier = Modifier.weight(1f))
        TextButton(onClick = { scope.launch { model.families.loadManaged(groupId) } }, modifier = Modifier.heightIn(min = 44.dp)) { Text("Try again") }
    }
}

/*
 * Waiting to join (the web's PendingList): each person who accepted, with Let them in (asked once, no words) and Not now;
 * someone already in another family can't be let in. An earlier Let them in kept for their keys before their account
 * changed is said, with Drop it and let them in.
 */
@Composable
private fun Waiting(model: DriveViewModel, groupId: String) {
    val alpine = Alpine.colors
    val families = model.families
    val people = families.waiting[groupId].orEmpty()
    if (people.isEmpty()) return
    SettingsGroup("Waiting to join") {
        for (person in people) key(person.userId) {
            val row = families.waitingRow(groupId, person.userId)
            val first = firstNameOf(person.name)
            Column(Modifier.settingsRow().padding(vertical = AlpineSpace.S1), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
                    PersonAvatar(person.name, person.userId)
                    Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                        Text(person.name, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(person.email, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                        if (person.inFamily) Text("Already in a family", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                }
                if (row.keptOther) Column(Modifier.fillMaxWidth().background(alpine.warningSoft, RoundedCornerShape(12.dp)).padding(AlpineSpace.S3), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    Text("$first’s account changed before this was sent. Drop it and let $first in again.",
                        style = MaterialTheme.typography.bodyMedium, color = alpine.ink)
                    com.hushos.app.ui.SecondButton(onClick = { families.dropAndLetIn(groupId, person) }, enabled = row.busy == null, modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp)) {
                        Text("Drop it and let them in")
                    }
                }
                if (!person.inFamily) {
                    val notNow = @Composable { wide: Modifier ->
                        com.hushos.app.ui.SecondButton(onClick = { families.askTurnDown(groupId, person) }, enabled = row.busy == null, modifier = wide.heightIn(min = 44.dp)) {
                            Text(if (row.busy == "decline") "Turning down" else "Not now", textAlign = TextAlign.Center)
                        }
                    }
                    val letIn = @Composable { wide: Modifier ->
                        com.hushos.app.ui.Button(onClick = { families.askLetIn(groupId, person) }, enabled = row.busy == null && !row.keptOther, modifier = wide.heightIn(min = 44.dp)) {
                            Text(if (row.busy == "send") "Letting them in" else "Let them in", textAlign = TextAlign.Center)
                        }
                    }
                    // Side by side, or one over the other where large text wouldn't fit half the width.
                    if (LocalDensity.current.fontScale > 1.4f) Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) { notNow(Modifier.fillMaxWidth()); letIn(Modifier.fillMaxWidth()) }
                    else Row(horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) { notNow(Modifier.weight(1f)); letIn(Modifier.weight(1f)) }
                }
                row.error?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.danger) }
            }
        }
    }
}

/* The invitations still open (the web's InvitationList): who and until when; who sent it and Cancel invitation in its menu. */
@Composable
private fun Invitations(model: DriveViewModel, groupId: String) {
    val alpine = Alpine.colors
    val families = model.families
    val open = families.invitations[groupId].orEmpty()
    if (open.isEmpty()) return
    val members = families.details[groupId]?.members.orEmpty()
    fun inviter(id: String?) = members.firstOrNull { it.userId.equals(id, ignoreCase = true) }?.let { m -> m.name + (m.email?.let { " ($it)" } ?: "") } ?: "a manager"
    SettingsGroup("Invitations") {
        for (invitation in open) key(invitation.id) {
            val email = invitation.email ?: "Someone invited"
            Row(Modifier.settingsRow(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
                    Text(email, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    Text("Open until ${dayOf(invitation.expiresAt)}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
                Box {
                    var menu by remember { mutableStateOf(false) }
                    // The dots end where the members' do; the button around them is reach.
                    IconButton(onClick = { menu = true }, modifier = Modifier.offset(x = 12.dp)) { Icon(Icons.Outlined.MoreVert, "More for $email", tint = alpine.inkMuted) }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                        Text("Invited by ${inviter(invitation.invitedBy)}", style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted,
                            modifier = Modifier.widthIn(max = 280.dp).padding(horizontal = 12.dp, vertical = AlpineSpace.S2))
                        DropdownMenuItem(text = { Text("Cancel invitation", color = alpine.danger) }, onClick = { menu = false; families.askCancel(groupId, invitation) })
                    }
                }
            }
        }
    }
}

/* "29 December", or "29 December 2027" in another year. */
private fun dayOf(iso: String): String = runCatching {
    val at = java.time.Instant.parse(iso).atZone(java.time.ZoneId.systemDefault())
    val pattern = if (at.year == java.time.LocalDate.now().year) "d MMMM" else "d MMMM yyyy"
    java.time.format.DateTimeFormatter.ofPattern(pattern, java.util.Locale.UK).format(at)
}.getOrDefault(iso)

/* Invite someone (the web's InviteDialog), drawn from the model's InviteAsk. */
@Composable
private fun InviteDialog(model: DriveViewModel, ask: InviteAsk) {
    val alpine = Alpine.colors
    val families = model.families
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissInvite() },
        title = { Text("Invite someone") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                androidx.compose.material3.OutlinedTextField(value = ask.email, onValueChange = { families.typeInvite(it) }, singleLine = true,
                    label = { Text("Email") }, placeholder = { Text("them@example.com") }, isError = ask.error != null, enabled = !ask.busy,
                    keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Email),
                    supportingText = { Text(ask.error ?: "The invitation is open for 7 days.", color = if (ask.error != null) alpine.danger else alpine.inkMuted) })
                // Let them manage the family: the whole row toggles the switch, as a settings row does.
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(value = ask.manages, enabled = !ask.busy, role = androidx.compose.ui.semantics.Role.Switch,
                    onValueChange = { families.inviteManages(it) }), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(end = AlpineSpace.S3)) {
                        Text("Let them manage the family", style = MaterialTheme.typography.bodyLarge)
                        if (ask.manages) Text("They’ll manage the family once they’re in.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                    androidx.compose.material3.Switch(checked = ask.manages, onCheckedChange = null, enabled = !ask.busy)
                }
            }
        },
        confirmButton = { TextButton(onClick = { families.sendInvite() }, enabled = !ask.busy && ask.email.isNotBlank()) { Text(if (ask.busy) "Sending" else "Send invitation") } },
        dismissButton = { TextButton(onClick = { families.dismissInvite() }, enabled = !ask.busy) { Text("Cancel") } },
    )
}

/* Both organizers after a handover's last step didn't land: the web's words for that state, and the plan's Finish handing over. */
@Composable
private fun FinishHandover(model: DriveViewModel, groupId: String, member: FamilyMemberRef) {
    val who = firstNameOf(member.name)
    Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        Text("$who is an organizer now, and so are you still.", style = MaterialTheme.typography.bodyMedium)
        com.hushos.app.ui.Button(onClick = { model.families.finishHandingOver(groupId, member) }, enabled = model.families.roleBusy == null,
            modifier = Modifier.heightIn(min = 44.dp)) { Text("Finish handing over to $who") }
    }
}

/* The web's RoleConfirm: what the change means, and its own action. */
@Composable
private fun RoleConfirmDialog(model: DriveViewModel, ask: RoleAsk, family: String) {
    val who = firstNameOf(ask.member.name)
    val (title, body, action) = when (ask.kind) {
        RoleKind.MANAGE -> Triple("Let $who manage the family?", "$who can invite people, let them in and change who manages $family.", "Let them manage")
        RoleKind.STOP -> Triple("Stop $who managing the family?", "$who keeps the family folders, but can’t change who’s in $family any more.", "Stop managing")
        RoleKind.ORGANIZER, RoleKind.FINISH -> Triple("Make $who the organizer?", "$who takes over the family’s billing.", "Make organizer")
        RoleKind.STAND_IN, RoleKind.NO_STAND_IN -> standInQuestion(who, ask.replaces?.let { firstNameOf(it.name) }, family)
    }
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { model.families.dismissRole() },
        title = { Text(title) },
        text = { Text(body) },
        confirmButton = { TextButton(onClick = { model.families.confirmRole() }) { Text(action) } },
        dismissButton = { TextButton(onClick = { model.families.dismissRole() }) { Text("Cancel") } },
    )
}

/*
 * Let them in, asked once (the web's Let them in dialog): who joins, where, and only when their invitation's statement gives
 * it as this phone checks it, that they'll manage the family. Cancel only closes.
 */
@Composable
private fun LetInDialog(model: DriveViewModel, ask: LetInAsk, family: String) {
    val first = firstNameOf(ask.person.name)
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { model.families.dismissLetIn() },
        title = { Text("Let $first in?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                Text("${ask.person.name} (${ask.person.email}) joins $family and gets the family folders.")
                if (ask.manages == true) Text("$first will manage the family.")
                // The invitation couldn't be checked: said calmly, with Try again; Let them in waits for a check that answers.
                if (ask.failed) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("HushOS couldn’t check this invitation right now.", color = Alpine.colors.inkMuted, modifier = Modifier.weight(1f))
                    TextButton(onClick = { model.families.retryLetIn() }, modifier = Modifier.heightIn(min = 44.dp)) { Text("Try again") }
                }
            }
        },
        confirmButton = { TextButton(onClick = { model.families.confirmLetIn() }, enabled = ask.roles != null) { Text("Let them in") } },
        dismissButton = { TextButton(onClick = { model.families.dismissLetIn() }) { Text("Cancel") } },
    )
}

@Composable
private fun TurnDownDialog(model: DriveViewModel, groupId: String, person: com.hushos.app.data.families.PendingPerson, family: String) {
    val alpine = Alpine.colors
    val first = firstNameOf(person.name)
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { model.families.turningDown = null },
        title = { Text("Turn $first down?") },
        text = { Text("They’ll need a new invitation to join $family.") },
        confirmButton = { TextButton(onClick = { model.families.turnDown(groupId, person) }) { Text("Turn down", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { model.families.turningDown = null }) { Text("Cancel") } },
    )
}

@Composable
private fun CancelInvitationDialog(model: DriveViewModel, groupId: String, invitation: com.hushos.app.data.families.OpenInvitation) {
    val alpine = Alpine.colors
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { model.families.cancelling = null },
        title = { Text(invitation.email?.let { "Cancel the invitation to $it?" } ?: "Cancel this invitation?") },
        text = { Text("The link in their email stops working.") },
        confirmButton = { TextButton(onClick = { model.families.cancelInvitation(groupId, invitation) }) { Text("Cancel invitation", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { model.families.cancelling = null }) { Text("Keep invitation") } },
    )
}

/*
 * A member: avatar, name and address, the role at the row's end (under the name where both don't fit), and what this phone's
 * check says where it matters: Verified, "Account changed", or that it couldn't be read. "Not verified" is in the menu, beside
 * Check it's Sam: on the row it read as a warning about somebody just invited.
 */
@Composable
private fun MemberRow(name: String, email: String?, userId: String, role: String, you: Boolean, standing: MemberStanding?, unread: Boolean,
    roleItems: List<Pair<String, () -> Unit>>, standIn: Boolean, takesOver: Long?, busy: Boolean, remove: RemoveItem?, check: () -> Unit) {
    val alpine = Alpine.colors
    var menu by remember { mutableStateOf(false) }
    val checkable = !you && !email.isNullOrEmpty()
    val acts = checkable || roleItems.isNotEmpty() || remove != null
    Box {
        Row(Modifier.settingsRow(if (acts) Modifier.clickable(onClickLabel = "More for $name") { menu = true } else Modifier.semantics(mergeDescendants = true) {}),
            verticalAlignment = Alignment.CenterVertically) {
            PersonAvatar(name, userId)
            Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(if (you) "$name (you)" else name, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(end = AlpineSpace.S3))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S1)) {
                        Text(role, style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
                        if (standIn) WordBadge("Stand-in")
                    }
                }
                if (!email.isNullOrEmpty()) Text(email, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                if (takesOver != null) Text("Takes over on ${com.hushos.app.data.families.TakeoverTime.day(takesOver)}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                if (!you) when {
                    standing == MemberStanding.CHANGED -> Text("Account changed", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    standing == MemberStanding.VERIFIED -> VerifiedLabel(true)
                    unread -> Text("Couldn’t check", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
            }
            if (acts) Icon(Icons.Outlined.MoreVert, null, tint = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
        }
        // Anchored at the row's end, under it, as the other menus on a row open, never over the next member.
        Box(Modifier.align(Alignment.BottomEnd)) { DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
            DropdownMenuItem(
                text = {
                    Column {
                        Text(if (standing == MemberStanding.VERIFIED) "Check again" else "Check it’s ${firstNameOf(name)}")
                        if (standing == MemberStanding.NOT_VERIFIED) Text("Not verified", style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
                    }
                }, enabled = checkable, onClick = { menu = false; check() },
            )
            for ((label, act) in roleItems) DropdownMenuItem(text = { Text(label) }, enabled = !busy, onClick = { menu = false; act() })
            remove?.let { item ->
                DropdownMenuItem(text = { WithReason("Remove from family", item.blocked, item.blocked == null && !busy) }, enabled = item.blocked == null && !busy, onClick = { menu = false; item.act() })
            }
        } }
    }
}

/* The family's folders: each opens as the Files list, read only; one that didn't open says why, as the web's row. */
@Composable
private fun Folders(model: DriveViewModel, view: FamilyView, open: (com.hushos.app.data.drive.NodeView) -> Unit, delete: ((com.hushos.app.data.families.FamilyArea) -> Unit)? = null,
    rename: ((com.hushos.app.data.families.FamilyArea, com.hushos.app.data.drive.NodeView, String) -> Unit)? = null,
    writable: (String) -> Boolean = { false }) {
    val alpine = Alpine.colors
    // A manager makes one from the button at the foot, so the empty line names only who can.
    if (view.areas.isEmpty()) EmptyState("No family folders yet", if (delete == null) "Someone who manages the family can make one." else null, Modifier.padding(top = 64.dp))
    for (area in view.areas.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name.orEmpty() })) {
        val root = area.root?.takeIf { area.openable }
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).then(if (root != null) Modifier.clickable { open(root) } else Modifier)
            .padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            FolderGlyph()
            Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                Text(area.name ?: "Family folder", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                area.line?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 2) }
            }
            // The folder's menu: the whole folder on this phone, and for a manager its name and Delete family folder (the
            // web's family space row).
            val top = root?.let { model.itemIn(area.workspaceId, it.id) }
            if (delete != null || top != null) Box {
                var menu by remember { mutableStateOf(false) }
                val called = area.name ?: "Family folder"
                IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "More for $called", tint = alpine.inkMuted) }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    if (top != null) KeepFolderItem(model, top, called) { menu = false }
                    if (delete != null) {
                        // Only one whose top folder opened here, and that can be written here, has a name to change.
                        val name = area.name
                        // Writable by the family as last accepted here, never the read-only page shown while a sync gets no answer.
                        if (rename != null && root != null && name != null && writable(area.workspaceId)) DropdownMenuItem(text = { Text("Rename") }, onClick = { menu = false; rename(area, root, name) })
                        DropdownMenuItem(text = { Text("Delete family folder", color = alpine.danger) }, onClick = { menu = false; delete(area) })
                    }
                }
            } else if (root != null) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
        }
    }
}

/* Keep on this phone for a whole family folder, as any folder's sheet offers it (ItemActions). */
@Composable
private fun KeepFolderItem(model: DriveViewModel, top: com.hushos.app.data.vault.Opened, name: String, close: () -> Unit) {
    val state by model.state.collectAsStateWithLifecycle()
    if (!com.hushos.app.ui.drive.capabilitiesOf(model, state, top).keepOffline) return
    when {
        (state.queued + state.transfers).any { it.kind == "keep" && it.node == top.id && !it.done } ->
            DropdownMenuItem(text = { Text("Keeping on this phone…") }, enabled = false, onClick = {})
        state.keptFolders.any(model.keepKey(top)::names) -> DropdownMenuItem(text = { Text("Remove from this phone") }, onClick = {
            close(); model.setKeptDownloaded(top, false)
        })
        else -> DropdownMenuItem(text = { Text("Keep on this phone") }, onClick = { close(); model.setKeptDownloaded(top, true) })
    }
}

/* The web's NewFamilyFolderDialog: a name, made for everyone in the family; its refusal stays on it. */
@Composable
private fun NewFolderDialog(model: DriveViewModel, ask: NewFolderAsk, family: String) {
    val alpine = Alpine.colors
    val families = model.families
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissNewFolder() },
        title = { Text("New family folder") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                androidx.compose.material3.OutlinedTextField(value = ask.name, onValueChange = { families.typeNewFolder(it) }, singleLine = true,
                    label = { Text("Name") }, placeholder = { Text("Photos") }, isError = ask.error != null, enabled = !ask.busy,
                    keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(capitalization = androidx.compose.ui.text.input.KeyboardCapitalization.Sentences),
                    supportingText = ask.error?.let { words -> { Text(words, color = alpine.danger) } })
            }
        },
        confirmButton = { TextButton(onClick = { families.confirmNewFolder() }, enabled = !ask.busy && ask.name.isNotBlank()) { Text(if (ask.busy) "Creating" else "Create") } },
        dismissButton = { TextButton(onClick = { families.dismissNewFolder() }, enabled = !ask.busy) { Text("Cancel") } },
    )
}

/* The web's RenameFamilyDialog: the name prefilled, Save; its refusal stays on it. */
@Composable
private fun RenameFamilyDialog(model: DriveViewModel, ask: FamilyRenameAsk) {
    val families = model.families
    val ready = !ask.busy && ask.name.isNotBlank() && ask.name.trim() != ask.was
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissRenameFamily() },
        title = { Text("Rename family") },
        text = {
            NameField(ask.name, { families.typeRenameFamily(it) }, ask.error, canSave = ready, onSave = { families.confirmRenameFamily() },
                enabled = !ask.busy, capitalization = androidx.compose.ui.text.input.KeyboardCapitalization.Words)
        },
        confirmButton = { TextButton(onClick = { families.confirmRenameFamily() }, enabled = ready) { Text(if (ask.busy) "Saving" else "Save") } },
        dismissButton = { TextButton(onClick = { families.dismissRenameFamily() }, enabled = !ask.busy) { Text("Cancel") } },
    )
}

/* The web's RenameFamilyFolderDialog: the name prefilled, Save; its refusal stays on it. */
@Composable
private fun RenameFolderDialog(model: DriveViewModel, ask: FolderRenameAsk) {
    val families = model.families
    val ready = !ask.busy && ask.name.isNotBlank() && ask.name.trim() != ask.was
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissRenameFolder() },
        title = { Text("Rename family folder") },
        text = {
            NameField(ask.name, { families.typeRenameFolder(it) }, ask.error, canSave = ready, onSave = { families.confirmRenameFolder() },
                enabled = !ask.busy, capitalization = androidx.compose.ui.text.input.KeyboardCapitalization.Sentences)
        },
        confirmButton = { TextButton(onClick = { families.confirmRenameFolder() }, enabled = ready) { Text(if (ask.busy) "Saving" else "Save") } },
        dismissButton = { TextButton(onClick = { families.dismissRenameFolder() }, enabled = !ask.busy) { Text("Cancel") } },
    )
}

/* Remove from family on a member's menu: why it can't be done yet (the web's removeBlocker), or what it does. */
class RemoveItem(val blocked: String?, val act: () -> Unit)

/* The web's removeBlocker: the family's only billing holder stays until someone else is the organizer. */
private fun removeBlocker(targetId: String, who: String, members: List<com.hushos.app.data.families.GroupDetail.Member>): String? {
    val active = members.filter { it.state == "active" }
    val target = active.firstOrNull { it.userId.equals(targetId, ignoreCase = true) } ?: return null
    if ("billing" !in target.roles) return null
    if (active.any { it !== target && "billing" in it.roles }) return null
    return "$who is the family’s only organizer. They need to make someone else one first."
}

/* The list landed, and what the family is now got no answer: nobody is said to be back on a guess. */
internal const val LET_BACK_IN_UNCONFIRMED = "Saved. HushOS is still checking the family."

/* A name from HushOS as a sentence says it: cleaned as every name is (shownName), then its first word. */
private fun shownFirst(name: String) = firstNameOf(shownName(name) ?: "Someone")

/* The web's title, and its line about whoever managed the family before. */
internal fun letBackInWords(people: List<FamilyMemberRef>, lostRole: List<FamilyMemberRef>, left: List<FamilyMemberRef> = emptyList()): String {
    fun names(some: List<FamilyMemberRef>) = namesInWords(some.map { shownFirst(it.name) })
    if (people.isEmpty()) return "${names(left)} left the family"
    val landed = "${names(people)} ${if (people.size == 1) "has" else "have"} the family folders again"
    return if (lostRole.isEmpty()) landed else "$landed. You can let ${names(lostRole)} manage again from their ${if (lostRole.size == 1) "row" else "rows"}."
}

/* The web's namesInWords: "Sam", "Sam and Maya", "Sam, Maya and Lea". */
private fun namesInWords(names: List<String>): String =
    if (names.size <= 1) names.firstOrNull().orEmpty() else names.dropLast(1).joinToString(", ") + " and " + names.last()

/* The web's RemoveDialog: asked once (and again for a plan it ends), then the removal's steps and what it came to. */
@Composable
private fun RemoveDialog(model: DriveViewModel, sheet: RemovalSheet, family: String) {
    val alpine = Alpine.colors
    val families = model.families
    val who = firstNameOf(sheet.member.name)
    val about = "$who loses the family folders straight away."
    val phase = sheet.phase
    val plan = phase as? RemovalPhase.ConfirmPlan
    val asking = phase == RemovalPhase.Confirm || plan != null
    val running = phase is RemovalPhase.Running
    val removed = phase is RemovalPhase.Done && phase.end is com.hushos.app.data.families.RemovalEnd.Removed
    val demoted = when (phase) { is RemovalPhase.Running -> phase.demote; is RemovalPhase.Done -> phase.demoted; else -> false }
    val finished = when (phase) { is RemovalPhase.Running -> phase.finished; is RemovalPhase.Done -> phase.finished; else -> false }
    val steps = buildList {
        if (demoted) add(com.hushos.app.data.families.RemovalStep.DEMOTE to "Stopping $who managing the family")
        add(com.hushos.app.data.families.RemovalStep.HOLD to "Pausing $who’s changes")
        if (finished) add(com.hushos.app.data.families.RemovalStep.FINISH to "Finishing an earlier key change")
        add(com.hushos.app.data.families.RemovalStep.REMOVE to "Removing $who")
    }
    val at = (phase as? RemovalPhase.Running)?.let { r -> steps.indexOfFirst { it.first == r.step } } ?: -1
    // One dialog throughout, its contents changing with the phase: never closed and opened again between them (a flicker).
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissRemove() },
        title = { Text(when { plan != null -> "Remove $who and end the plan?"; asking -> "Remove $who from $family?"; else -> "Remove $who" }) },
        text = {
            if (asking) Text(plan?.line ?: about)
            else Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                // One that stopped part way took nothing away yet.
                if (running || removed) Text(about)
                Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    steps.forEachIndexed { index, (_, label) ->
                        val done = removed || (at >= 0 && index < at)
                        val current = index == at
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
                                when {
                                    done -> Icon(Icons.Outlined.Check, null, tint = alpine.primary, modifier = Modifier.size(16.dp))
                                    current -> androidx.compose.material3.CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = alpine.inkMuted)
                                    else -> Box(Modifier.size(6.dp).background(alpine.inkMuted.copy(alpha = 0.4f), RoundedCornerShape(3.dp)))
                                }
                            }
                            Spacer(Modifier.width(AlpineSpace.S2))
                            Text(label, color = if (current || done) alpine.ink else alpine.inkMuted)
                        }
                    }
                }
                if (phase is RemovalPhase.Done) RemovalOutcome(phase.end, who, family, sheet.member.userId, { id ->
                    families.details[sheet.groupId]?.members?.firstOrNull { it.userId.equals(id, ignoreCase = true) }?.name?.let(::firstNameOf)
                }) { families.runRemove(demote = true) }
                if (phase is RemovalPhase.Error) Text(phase.words, color = alpine.danger)
            }
        },
        confirmButton = {
            when {
                plan != null -> TextButton(onClick = { families.runRemove(plan.demote, plan.ids, plan.carried) }) { Text("Remove and end the plan", color = alpine.danger, textAlign = TextAlign.Center) }
                asking -> TextButton(onClick = { families.runRemove(demote = false) }) { Text("Remove from family", color = alpine.danger, textAlign = TextAlign.Center) }
                else -> TextButton(onClick = { families.dismissRemove() }, enabled = !running) { Text(if (removed) "Done" else "Close") }
            }
        },
        dismissButton = when {
            asking -> ({ TextButton(onClick = { families.dismissRemove() }) { Text("Cancel") } })
            phase is RemovalPhase.Error -> ({ TextButton(onClick = { families.askRemoveAgain() }) { Text("Try again") } })
            else -> null
        },
    )
}

/* What a removal came to, in the web's words (its RemoveDialog's Outcome). */
@Composable
private fun RemovalOutcome(end: com.hushos.app.data.families.RemovalEnd, who: String, family: String, targetId: String, nameOf: (String) -> String?, demoteThenRemove: () -> Unit) {
    val alpine = Alpine.colors
    when (end) {
        is com.hushos.app.data.families.RemovalEnd.Removed ->
            Text(com.hushos.app.data.families.removedWords(who, family))
        is com.hushos.app.data.families.RemovalEnd.Held -> {
            val by = end.heldBy
            // Named only as route 3 names them; nobody is blamed on a guess.
            val holder = by?.takeIf { !it.equals(targetId, ignoreCase = true) }?.let(nameOf)
            if (by == null || !by.equals(targetId, ignoreCase = true) || !end.targetManages)
                Text(holder?.let { "$it paused your changes in $family, so $who wasn’t removed. Ask $it, or try later." }
                    ?: "Your changes in $family are paused, so $who wasn’t removed. Ask another manager, or try later.")
            else Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                Text("$who also manages $family and paused your changes. Stop them managing it first; then HushOS removes them.")
                TextButton(onClick = demoteThenRemove) { Text("Stop managing, then remove", color = alpine.danger, textAlign = TextAlign.Center) }
            }
        }
        com.hushos.app.data.families.RemovalEnd.Changed -> Text("$who isn’t in $family any more.")
        // Still in the family, not as confirmed: the web's members-changed words, nothing changed.
        com.hushos.app.data.families.RemovalEnd.Moved -> Text("$family changed while you were working on it. Try again.")
        is com.hushos.app.data.families.RemovalEnd.Pending -> Text(end.words)
        com.hushos.app.data.families.RemovalEnd.Wiped -> Text("You’re not in $family any more.")
        is com.hushos.app.data.families.RemovalEnd.Failed -> Text(end.words, color = alpine.danger)
        // Asked in its own step (ConfirmPlan), never shown as an outcome.
        is com.hushos.app.data.families.RemovalEnd.EndsLapsed -> {}
    }
}

/* The web's DeleteFamilyFolderDialog: what deleting means for everyone, asked once; its refusal stays on it. */
@Composable
private fun DeleteFolderDialog(model: DriveViewModel, ask: FolderAsk, family: String) {
    val alpine = Alpine.colors
    val families = model.families
    // What was sent through links into it and isn't added yet.
    val loss = com.hushos.app.ui.sharing.rememberLoss(ask.workspaceId, ask.again) { model.addLinks.lossOfFolder(ask.workspaceId) }
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { families.dismissDeleteFolder() },
        title = { Text("Delete “${ask.name}”?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                Text("Everyone in $family loses it now, and it can’t be restored. Copies people kept stay with them.")
                com.hushos.app.ui.sharing.LossLine(loss)
                ask.error?.let { Text(it, color = alpine.danger) }
            }
        },
        confirmButton = { TextButton(onClick = { families.confirmDeleteFolder(loss.told) }, enabled = !ask.busy && loss.known) { Text("Delete", color = if (ask.busy || !loss.known) alpine.inkMuted else alpine.danger) } },
        dismissButton = { TextButton(onClick = { families.dismissDeleteFolder() }, enabled = !ask.busy) { Text("Cancel") } },
    )
}

/* The folder mark the lists draw, without an item. */
@Composable
private fun FolderGlyph() {
    Mark(com.hushos.app.data.vault.Opened(FOLDER_NODE, com.hushos.core.NodeMetadata("", null, null, null, emptyMap())), null, box = 36.dp)
}

private val FOLDER_NODE = com.hushos.app.data.drive.NodeView("", "", null, "folder", 0uL, 0uL, "", 0uL, "", null, null, null, null)

/* Try again on a family that couldn't be checked: the family itself when listed, else the list, in one session. */
private suspend fun tryAgain(families: FamiliesModel, groupId: String) {
    val session = families.begin() ?: return
    families.list?.firstOrNull { it.id == groupId }?.let { families.refreshFamily(it, session = session) } ?: families.refreshFamilies(force = true, session = session)
}

/* What the family's check on this phone found, above everything else on its page. */
@Composable
private fun Alerts(model: DriveViewModel, groupId: String, name: String, state: FamilyState?, organizer: String?) {
    val scope = rememberCoroutineScope()
    when (state) {
        is FamilyState.Fork -> ForkAlert(name, state.fork, organizer)
        is FamilyState.Failed -> Notice("Couldn’t check $name", state.words) {
            TextButton(onClick = { scope.launch { tryAgain(model.families, groupId) } }) { Text("Try again") }
        }
        // The page's words for a removal, as iOS and the web's family page say them; a folder of it says the folder's (FilesScreen).
        FamilyState.Wiped -> Notice("You’re not in $name any more", "What this device kept of the family has been cleared.")
        is FamilyState.Accepted -> {
            val view = state.view
            if (view.ownEntryWrong) Notice("$name has your account wrong on this device", "Ask someone who manages the family to check it’s you, from the family’s page.")
            else if (view.ownEntryBehind) Note("A manager’s device updates your account in $name the next time they open the family.")
            for (foreign in view.foreign) Notice(foreign.title(name), foreign.body(name) { owner -> model.families.list?.firstOrNull { it.id == owner }?.name })
            if (view.recordReset) Note("This device lost its saved check of $name, so HushOS checked it again.")
        }
        else -> {}
    }
}

/* A notice in the warning colours, never the danger ones (6.11's rule for the hard warning, kept for every family notice). */
@Composable
private fun Notice(title: String, body: String?, action: (@Composable () -> Unit)? = null) {
    val alpine = Alpine.colors
    Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2).background(alpine.warningSoft, RoundedCornerShape(12.dp)).padding(AlpineSpace.S4),
        verticalArrangement = Arrangement.spacedBy(AlpineSpace.S1)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Outlined.WarningAmber, null, tint = alpine.warning, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(AlpineSpace.S2))
            Text(title, style = MaterialTheme.typography.titleSmall, color = alpine.ink)
        }
        body?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.ink) }
        action?.invoke()
    }
}

@Composable
private fun Note(text: String) {
    val alpine = Alpine.colors
    Text(text, style = MaterialTheme.typography.bodyMedium, color = alpine.ink,
        modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2).background(alpine.tint, RoundedCornerShape(12.dp)).padding(AlpineSpace.S4))
}

/* The hard warning (6.11, the web's ForkAlert): calm words in the warning colours, with both sides under Technical details. */
@Composable
fun ForkAlert(name: String, fork: FamilyFork, organizer: String?) {
    Notice("$name looks different on this device", "Changes are paused here. Tell ${organizer ?: "the others"}, and check each other from the family page.") {
        TechnicalDetails {
            Text("${if (fork.memberList) "Member list version" else "Family key version"} ${fork.version}", style = MaterialTheme.typography.bodySmall)
            for (side in fork.sides) {
                Text("From ${side.from.joinToString(", ")}", style = MaterialTheme.typography.bodySmall, color = Alpine.colors.inkMuted)
                Text(side.digest, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
            }
        }
    }
}

/* What the family's member list and key are on this phone, to compare with someone else's: from the page's menu. */
@Composable
private fun TechnicalDialog(view: FamilyView, close: () -> Unit) {
    val alpine = Alpine.colors
    androidx.compose.material3.AlertDialog(
        onDismissRequest = close,
        title = { Text("Technical details") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                for ((label, value) in listOf("Member list version" to "${view.rosterVersion}", "Member list digest" to view.rosterDigest,
                    "Family key version" to "${view.groupKeyVersion}", "Family folders" to "${view.areas.size}")) Column(Modifier.semantics(mergeDescendants = true) {}) {
                    Text(label, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    if (value == view.rosterDigest) androidx.compose.foundation.text.selection.SelectionContainer { Text(value, style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace, color = alpine.ink) }
                    else Text(value, style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text("Done") } },
    )
}

/*
 * A family folder, as the Files list (BrowseScreen), opened from the family's page: found through its family's last
 * accepted view, which listed it through the ledger. Read only (BrowseScreen's family gates).
 */
@Composable
fun FamilyFolderScreen(model: DriveViewModel, state: DriveState, groupId: String, rootId: String, workspaceId: String?, onBack: () -> Unit) {
    // The top folder as last opened here, held by the families beside the drive so a rotation or a fold keeps it: a
    // removal or a refusal forgets its row, and the folder stays on screen saying so (BrowseScreen's family problem).
    // This family's own top folder: its workspace's row of the id, never another's (an older route without one checks again).
    val live = workspaceId?.let { model.itemIn(it, rootId) }
    if (live != null) androidx.compose.runtime.SideEffect { model.families.hold(live) }
    val root = live ?: workspaceId?.let { model.families.held(it, rootId) }
    if (root == null) {
        // Not open in this process (a restart, or the family cleared it): the page checks the family again.
        LaunchedEffect(rootId) { onBack() }
        return
    }
    BrowseScreen(model, state, start = root, onLeave = { model.families.release(root.node.workspaceId, rootId); onBack() })
}
