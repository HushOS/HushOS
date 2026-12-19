package com.hushos.app.ui.sharing

import androidx.compose.runtime.retain.retain
import android.content.Context
import android.graphics.BitmapFactory
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.LibraryAdd
import androidx.compose.material.icons.outlined.DownloadForOffline
import androidx.compose.material.icons.outlined.RemoveCircleOutline
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.PersonRemove
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.trust.GranterTrust
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.trust.SharedByMe
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.StopWords
import com.hushos.app.ui.AccessText
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.FieldHeight
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.OpeningScreen
import com.hushos.app.ui.PillField
import com.hushos.app.ui.SensitiveClipboard
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.SkeletonRows
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.drive.BrowseScreen
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.ItemActions
import com.hushos.app.ui.drive.ItemHeader
import com.hushos.app.ui.drive.ItemSheet
import com.hushos.app.ui.drive.ListCapabilities
import com.hushos.app.ui.drive.Mark
import com.hushos.app.ui.drive.SendCopy
import com.hushos.app.ui.drive.SheetRow
import com.hushos.app.ui.drive.mimeOf
import com.hushos.app.ui.drive.FolderPlace
import com.hushos.app.ui.drive.thumbnailKey
import com.hushos.app.ui.drive.whenText
import com.hushos.app.ui.openWith
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch
import java.time.Instant

private fun first(name: String, email: String) = name.trim().split(Regex("\\s+")).firstOrNull { it.isNotEmpty() } ?: email.substringBefore('@')

/* What this account shared out, grouped as the Shared tab shows it: per item for people, per link for links. */
private data class Outgoing(val item: Opened?, val name: String, val shares: List<SharedByMe>, val link: SharedByMe?)

/*
 * Shared, in two halves. With me: what others handed this account, each row
 * saying who and what you can do, with Open, Save a copy and Report in its ⋮
 * sheet, and a field to open a HushOS link. By me: what this account handed out,
 * to people and by link, where Stop sharing and Turn off link ask once.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun SharedScreen(model: DriveViewModel, state: DriveState) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // The shared folder open, saved by id so it comes back after a rotation or a restart.
    var openedId by rememberSaveable { mutableStateOf<String?>(null) }
    val opened = openedId?.let { id -> state.shares?.firstNotNullOfOrNull { it.root?.takeIf { root -> root.id == id } } ?: model.item(id) }
    // A pasted link carries its key: memory only, never the saved-state bundle the system writes to disk.
    var linkText by retain { mutableStateOf("") }
    // Saveable, as on Account: a rotation keeps People (and Your twelve words above it) open.
    var people by rememberSaveable { mutableStateOf(false) }
    var byMe by rememberSaveable { mutableStateOf(false) }
    var mine by remember { mutableStateOf<List<SharedByMe>?>(null) }
    var mineFailed by remember { mutableStateOf(false) }
    var received by retain { mutableStateOf<Vault.ShareMount?>(null) }
    // Review on a waiting row (6.7), and the row whose Open is running.
    var review by retain { mutableStateOf<ContactStep?>(null) }
    var waitingOpen by remember { mutableStateOf<String?>(null) }
    var reporting by retain { mutableStateOf<Vault.ShareMount?>(null) }
    var outgoing by retain { mutableStateOf<Outgoing?>(null) }
    var stopping by retain { mutableStateOf<Outgoing?>(null) }
    var sharing by retain { mutableStateOf<Opened?>(null) }
    var sending by retain { mutableStateOf<Opened?>(null) }
    // A received item's Rename, Colour, Versions or Info, opened from its sheet.
    var acting by retain { mutableStateOf<Pair<Opened, ItemSheet>?>(null) }
    var reload by remember { mutableStateOf(0) }
    suspend fun loadMine() { val rows = model.sharedByMe(); mineFailed = rows == null; if (rows != null) mine = rows }
    // Read again when what this account shares changed (a restore, a change from another device, a share stopped) while it is open.
    LaunchedEffect(byMe, reload, state.accessLoads) { if (byMe) loadMine() }
    // A link opened from elsewhere (retyped whole on a link that was cut short).
    LaunchedEffect(state.request) {
        val request = state.request ?: return@LaunchedEffect
        if (request.startsWith("link:")) { model.showLink(request.removePrefix("link:")); model.clearRequest() }
        // /app/shared?view=by-me: the By me side, at the top of the tab.
        if (request.startsWith("shared:")) { byMe = request == "shared:true"; model.closeLink(); openedId = null; model.clearRequest() }
    }
    model.link?.let { session ->
        LinkBrowser(model, state, session) { model.closeLink() }
        return
    }
    openedId?.let { id ->
        // A shared folder gets the full Files screen: search, select, paste, add, all in the sharer's drive.
        val root = opened
        if (root != null) BrowseScreen(model, state, start = root, onLeave = { openedId = null })
        else {
            // After a restart the shares are listed again before the folder can be found.
            LaunchedEffect(id) { if (state.shares == null) model.refreshShares() }
            LaunchedEffect(state.shares) { if (state.shares != null && opened == null && model.find(id) == null) openedId = null }
            OpeningScreen()
        }
        return
    }
    LaunchedEffect(Unit) { model.refreshShares() }
    // The top folder reads as Files, as everywhere else in the app.
    fun nameOf(item: Opened?) = when { item == null -> "Item outside this workspace"; item.id == state.rootId -> "Files"; else -> item.name }
    fun open(item: Opened) {
        if (item.isFolder) openedId = item.id else if (!model.showArchive(item) && !model.showViewer(item, state.shares.orEmpty().mapNotNull { it.root })) scope.launch { model.downloadOpened(item)?.let { (uri, opened) -> openWith(context, uri, mimeOf(opened), model, opened.name, opened.id, opened.node.workspaceId) } }
    }
    Scaffold(contentWindowInsets = WindowInsets(0), containerColor = alpine.ground, topBar = {
        DestinationBar("Shared") {
            TextButton(onClick = { people = true }) {
                Icon(Icons.Outlined.Group, null, modifier = Modifier.size(20.dp)); Spacer(Modifier.size(AlpineSpace.S2))
                // Short on screen; its full name for TalkBack, the place's name everywhere else.
                Text("Contacts")
            }
        }
    }) { padding ->
        Column(Modifier.padding(padding)) {
            if (state.unreachable) OfflineCapsule()
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) {
                SegmentedButton(selected = !byMe, onClick = { byMe = false }, shape = SegmentedButtonDefaults.itemShape(0, 2)) { Text("With me") }
                SegmentedButton(selected = byMe, onClick = { byMe = true }, shape = SegmentedButtonDefaults.itemShape(1, 2)) { Text("By me") }
            }
            PullToRefreshBox(
                isRefreshing = "shares" in state.loading && state.shares != null,
                onRefresh = { if (byMe) scope.launch { loadMine() } else model.refreshShares() },
                modifier = Modifier.weight(1f),
            ) {
                LazyColumn(Modifier.fillMaxSize()) {
                    if (!byMe) {
                        item(key = "open-link") {
                            // The app's field and a tonal button of the field's height, centred on one row.
                            Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
                                PillField(
                                    value = linkText, onValueChange = { linkText = it }, placeholder = "Paste a HushOS link",
                                    leadingIcon = { Icon(Icons.Outlined.ContentPaste, null, tint = Alpine.colors.ink) },
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = androidx.compose.ui.text.input.ImeAction.Go),
                                    keyboardActions = androidx.compose.foundation.text.KeyboardActions(onGo = { if (linkText.contains("/s/")) model.showLink(linkText.trim()) }),
                                    modifier = Modifier.weight(1f),
                                )
                                FilledTonalButton(
                                    enabled = linkText.contains("/s/"), onClick = { model.showLink(linkText.trim()) },
                                    modifier = Modifier.padding(start = AlpineSpace.S2).height(FieldHeight),
                                ) { Text("Open") }
                            }
                        }
                        val shares = state.shares
                        when {
                            shares == null && state.sharesFailed -> item(key = "error") {
                                EmptyState("Couldn’t load what’s shared", "Check your connection and try again.", modifier = Modifier.padding(top = 64.dp)) {
                                    Button(onClick = { model.refreshShares() }) { Text("Try again") }
                                }
                            }
                            shares == null -> item(key = "loading") { SkeletonRows(4) }
                            shares.isEmpty() -> item(key = "empty") {
                                EmptyState("Nothing shared with you yet", "When someone shares a folder or file with you, it shows up here.", modifier = Modifier.padding(top = 64.dp))
                            }
                        }
                        items(shares.orEmpty(), key = { it.share.id }) { mount ->
                            ReceivedRow(model, state, mount, onOpen = { mount.root?.let { open(it) } }, onMore = { received = mount },
                                opening = waitingOpen, onWaiting = { act ->
                                    when (act) {
                                        is GranterTrust.Changed -> review = ContactStep.Changed(act.change)
                                        is GranterTrust.Unchecked -> model.refreshShares()
                                        else -> {
                                            // The person's own Open: adds them back or follows them, then everything they shared mounts.
                                            waitingOpen = mount.share.id
                                            scope.launch {
                                                model.openWaiting(mount.share).onFailure { failure ->
                                                    if (failure is GranterTrust.Changed) review = ContactStep.Changed(failure.change)
                                                    else model.notify("Couldn’t open this. ${com.hushos.app.data.platform.Problems.say(failure, "Try again.")}")
                                                }
                                                waitingOpen = null
                                            }
                                        }
                                    }
                                })
                        }
                    } else {
                        val rows = mine
                        val withPeople = rows.orEmpty().filter { it.share != null }.groupBy { it.node.id }
                            .map { (_, list) -> Outgoing(list.first().item, nameOf(list.first().item), list, null) }
                        val links = rows.orEmpty().filter { it.link != null }.map { Outgoing(it.item, nameOf(it.item), emptyList(), it) }
                        when {
                            rows == null && mineFailed -> item(key = "error") {
                                EmptyState("Couldn’t load what’s shared", "Check your connection and try again.", modifier = Modifier.padding(top = 64.dp)) {
                                    Button(onClick = { reload++ }) { Text("Try again") }
                                }
                            }
                            rows == null -> item(key = "loading") { SkeletonRows(4) }
                            rows.isEmpty() -> item(key = "empty") {
                                EmptyState("You haven’t shared anything yet", "Choose Share on any folder or file to let someone open it.", modifier = Modifier.padding(top = 64.dp))
                            }
                            else -> {
                                item(key = "people") { Subheader("With people") }
                                if (withPeople.isEmpty()) item(key = "no-people") { Text("Nobody yet", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) }
                                items(withPeople, key = { "p:" + it.shares.first().node.id }) { row ->
                                    OutgoingRow(model, state, row, onOpen = { row.item?.let { sharing = it } }, onMore = { outgoing = row })
                                }
                                item(key = "links") { Subheader("Links") }
                                if (links.isEmpty()) item(key = "no-links") { Text("No links on", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) }
                                items(links, key = { "l:" + it.link!!.id }) { row -> OutgoingRow(model, state, row, onOpen = { row.item?.let { sharing = it } }, onMore = { outgoing = row }) }
                            }
                        }
                    }
                }
            }
        }
    }
    // Review on a row whose granter's account changed (6.7): Continue or a check, then Shared mounts again.
    review?.let { step -> ContactStepSheet(model, step, resolved = { model.refreshShares() }) { review = null } }
    received?.let { mount ->
        val root = mount.root
        val from = first(mount.share.granterName, mount.share.granterEmail)
        Sheet(onDismissRequest = { received = null }) {
            // An editor's sheet holds up to ten rows: it scrolls, as the item sheet does.
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S4)) {
                if (root != null) ItemHeader(model, state, root, subtitle = "${com.hushos.app.data.families.receivedFrom(mount.share)} · ${if (mount.share.role == "editor") "can edit" else "can view"}")
                HorizontalDivider(color = alpine.divider)
                if (root != null) {
                    // What the table gives the top of a share, by the role it came with (ListCapabilities, `top`): a viewer's
                    // changes nothing; an editor's is renamed, coloured and has its versions, but is moved, copied or trashed
                    // only inside the shared folder.
                    // From the mount's own role, as checked when it was mounted: known on a cold start, before one's own drive is.
                    val can = ListCapabilities.of(FolderPlace.Shared(editor = mount.share.role == "editor", besideIt = false), top = true)
                    SheetRow("Open", Icons.Outlined.FolderOpen) { received = null; open(root) }
                    if (can.item.open && !root.isFolder) SheetRow("Send a copy", Icons.AutoMirrored.Outlined.Send) { received = null; sending = root }
                    // On this phone, as for this drive's own: a shared folder is kept current through its share.
                    if (can.item.keepOffline) {
                        val key = model.keepKey(root)
                        val kept = if (root.isFolder) state.keptFolders.any(key::names) else state.offline.any(key::names)
                        if (kept) SheetRow("Remove from this phone", Icons.Outlined.RemoveCircleOutline) {
                            received = null; model.setKeptDownloaded(root, false); model.notify("Removed “${root.name}” from this phone. It’s still in HushOS.")
                        } else SheetRow("Keep on this phone", Icons.Outlined.DownloadForOffline) { received = null; model.setKeptDownloaded(root, true) }
                    }
                    if (can.item.saveCopy) SheetRow("Save a copy to my files", Icons.Outlined.LibraryAdd) { received = null; model.saveCopy(listOf(root)) }
                    if (can.item.change) {
                        SheetRow("Rename", Icons.Outlined.Edit) { received = null; acting = root to ItemSheet.RENAME }
                        if (root.isFolder) SheetRow("Colour", Icons.Outlined.Palette) { received = null; acting = root to ItemSheet.COLOUR }
                    }
                    if (can.item.versions && !root.isFolder) SheetRow("Versions", Icons.Outlined.History) { received = null; acting = root to ItemSheet.VERSIONS }
                    if (can.item.info) SheetRow("Info", Icons.Outlined.Info) { received = null; acting = root to ItemSheet.INFO }
                    if (can.item.report) {
                        HorizontalDivider(Modifier.padding(horizontal = AlpineSpace.S4), color = alpine.divider)
                        SheetRow("Report", Icons.Outlined.Flag) { received = null; reporting = mount }
                    }
                }
            }
        }
    }
    acting?.let { (item, sheet) -> ItemActions(model, state, item, open = sheet) { acting = null } }
    reporting?.let { mount ->
        mount.root?.let { item ->
            ReportSheet(item, model.reportsGoTo(state), dismiss = { reporting = null }, from = first(mount.share.granterName, mount.share.granterEmail)) { category, reason, email ->
                model.report(item, category, reason, email)
            }
        }
    }
    outgoing?.let { row ->
        val link = row.link
        Sheet(onDismissRequest = { outgoing = null }) {
            Column(Modifier.fillMaxWidth().padding(bottom = AlpineSpace.S4)) {
                row.item?.let { ItemHeader(model, state, it, subtitle = whoOf(row), open = link != null) }
                HorizontalDivider(color = alpine.divider)
                if (link?.link != null && row.item != null) SheetRow("Copy link", Icons.Outlined.Link) {
                    outgoing = null
                    scope.launch {
                        val url = model.linkUrl(link.link, row.item)
                        if (url != null) {
                            SensitiveClipboard.copy(context, "HushOS link", url)
                            model.notify("Link copied. Anyone with it can view “${row.name}”.")
                        } else model.notify("This link was made before links could be shown again. Turn it off and make a new one.")
                    }
                }
                if (row.item != null) SheetRow("Who can open", Icons.Outlined.Group) { outgoing = null; sharing = row.item }
                HorizontalDivider(Modifier.padding(horizontal = AlpineSpace.S4), color = alpine.divider)
                if (row.item != null) SheetRow(if (link != null) "Turn off link" else "Stop sharing", if (link != null) Icons.Outlined.LinkOff else Icons.Outlined.PersonRemove, danger = true) {
                    outgoing = null; stopping = row
                }
            }
        }
    }
    stopping?.let { row ->
        val item = row.item ?: return@let
        val who = whoNames(row)
        AlertDialog(
            onDismissRequest = { stopping = null },
            title = { Text(if (row.link != null) "Turn off this link?" else "Stop sharing “${row.name}”?") },
            text = { Text(if (row.link != null) "Anyone who has it can’t open “${row.name}” any more." else "$who can’t open it in HushOS any more, but copies they downloaded stay with them.") },
            confirmButton = { TextButton(onClick = {
                stopping = null
                scope.launch {
                    val current = model.item(item.id) ?: item
                    val stop = if (row.link != null) model.revokeLink(row.link.link!!, current) else model.revokeShares(row.shares.mapNotNull { it.share }, current)
                    val ok = stop == StopWords.Stop.DONE
                    // A refusal was said in its own words already (the alert); the notice is for one that couldn't be sent.
                    if (ok || (stop == StopWords.Stop.FAILED && model.state.value.error == null)) model.notify(when {
                        !ok && row.link != null -> "Couldn’t turn the link off. Check your connection and try again."
                        !ok -> "Couldn’t stop sharing. Check your connection and try again."
                        row.link != null -> "Link turned off"
                        else -> "$who can’t open “${row.name}” any more"
                    })
                    // By me reads its list again when the answer changed (accessLoads).
                    model.refreshAccess()
                }
            }) { Text(if (row.link != null) "Turn off link" else "Stop sharing", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { stopping = null }) { Text("Cancel") } },
        )
    }
    if (people) PeopleSheet(model, state) { people = false }
    sending?.let { item -> SendCopy(model, state, listOf(item)) { sending = null } }
    sharing?.let { item -> ShareSheet(model, state, item) { sharing = null; model.refreshAccess() } }
}

private fun whoNames(row: Outgoing): String = names(row.shares.mapNotNull { it.share }.map { it.granteeName.ifEmpty { it.granteeEmail } })

/* "Sam, Priya and Erik · can edit · since 14 Aug", or "Anyone with the link · opened 3 times". */
private fun whoOf(row: Outgoing): String {
    row.link?.link?.let { return "Anyone with the link · " + describeLink(it).replaceFirstChar { c -> c.lowercase() } }
    val shares = row.shares.mapNotNull { it.share }
    val roles = shares.map { it.role }.distinct()
    val role = when (roles.singleOrNull()) { "editor" -> "can edit"; "viewer" -> "can view"; else -> "some can edit" }
    val since = shares.mapNotNull { runCatching { Instant.parse(it.createdAt).toEpochMilli() }.getOrNull() }.minOrNull()?.let { whenText(it) }
    return listOfNotNull(names(shares.map { first(it.granteeName, it.granteeEmail) }), role, since?.let { "since " + it.replaceFirstChar { c -> c.lowercase() } }).joinToString(" · ")
}

/* Something someone shared with this account: its mark, its name, who and what you can do. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ReceivedRow(model: DriveViewModel, state: DriveState, mount: Vault.ShareMount, onOpen: () -> Unit, onMore: () -> Unit, opening: String?, onWaiting: (GranterTrust) -> Unit) {
    val alpine = Alpine.colors
    val root = mount.root
    val from = first(mount.share.granterName, mount.share.granterEmail)
    val trust = mount.trust
    if (root == null && trust != null) {
        // Waiting on the person, said calmly (docs/optional-verification.md 6.4): Open (which adds or follows them), Review
        // (an account that changed), Try again (a check that couldn't run), or nothing they can do yet.
        val action = when (trust) {
            is GranterTrust.Waiting -> if (opening == mount.share.id) "Opening…" else "Open"
            is GranterTrust.Changed -> "Review"
            is GranterTrust.Unchecked -> "Try again"
            is GranterTrust.Unverified, is GranterTrust.Reshare -> null
        }
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(36.dp).background(alpine.tint, CircleShape), contentAlignment = Alignment.Center) {
                Icon(if (mount.share.node.isFolder) Icons.Outlined.Folder else Icons.AutoMirrored.Outlined.InsertDriveFile, null, tint = alpine.inkMuted, modifier = Modifier.size(20.dp))
            }
            Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                Text("Shared by $from", style = MaterialTheme.typography.bodyLarge)
                Text(trust.message.orEmpty(), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            }
            action?.let { TextButton(enabled = opening == null, onClick = { onWaiting(trust) }) { Text(it) } }
        }
        return
    }
    if (root == null) {
        // A share whose name can't be read: who it came from, and what to do.
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(36.dp).background(alpine.dangerSoft, CircleShape), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.WarningAmber, null, tint = alpine.danger, modifier = Modifier.size(20.dp)) }
            Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                Text("Shared by $from", style = MaterialTheme.typography.bodyLarge)
                Text(mount.error?.takeIf { mount.explained } ?: "Couldn’t open this. Ask $from to share it again.", style = MaterialTheme.typography.bodyMedium, color = alpine.danger)
            }
        }
        return
    }
    LaunchedEffect(thumbnailKey(root)) { model.thumbnail(root) }
    val thumbnail = state.thumbnails[thumbnailKey(root)]
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).combinedClickable(onClick = onOpen, onLongClick = onMore).padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { Mark(root, bitmap) }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp)) {
            Text(root.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                // A family's share: its maker's record is what is checked, in place of the item's own mark.
                if (mount.share.family != null) com.hushos.app.data.families.familyShareMark(mount.familyVerified)?.let { label ->
                    Text(label, style = MaterialTheme.typography.labelSmall, color = alpine.warning, maxLines = 1,
                        modifier = Modifier.background(alpine.warningSoft, androidx.compose.foundation.shape.RoundedCornerShape(4.dp)).padding(horizontal = 6.dp, vertical = 1.dp))
                } else UnverifiedMark(model, state, root)
                Text("${com.hushos.app.data.families.receivedFrom(mount.share)} · ${if (mount.share.role == "editor") "can edit" else "can view"}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1)
            }
        }
        if (state.opening[root.id] != null) androidx.compose.material3.CircularProgressIndicator(modifier = Modifier.padding(horizontal = 13.dp).size(22.dp), strokeWidth = 2.5.dp)
        else IconButton(onClick = onMore) { Icon(Icons.Outlined.MoreVert, "More for ${root.name}", tint = alpine.inkMuted) }
    }
}

/* Something this account shared: who has it, or the link and how it's been used. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OutgoingRow(model: DriveViewModel, state: DriveState, row: Outgoing, onOpen: () -> Unit, onMore: () -> Unit) {
    val alpine = Alpine.colors
    val item = row.item
    item?.let { LaunchedEffect(thumbnailKey(it)) { model.thumbnail(it) } }
    val thumbnail = item?.let { state.thumbnails[thumbnailKey(it)] }
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).combinedClickable(enabled = item != null, onClick = onOpen, onLongClick = onMore).padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { if (item != null) Mark(item, bitmap) else Icon(Icons.Outlined.Link, null, tint = alpine.inkMuted) }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp)) {
            Text(row.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            AccessText(whoOf(row), linked = row.link != null)
        }
        if (item != null) IconButton(onClick = onMore) { Icon(Icons.Outlined.MoreVert, "More for ${row.name}", tint = alpine.inkMuted) }
    }
}
