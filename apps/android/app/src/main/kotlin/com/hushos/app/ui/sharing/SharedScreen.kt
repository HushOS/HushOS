package com.hushos.app.ui.sharing

import androidx.compose.runtime.retain.retain
import android.content.Context
import android.graphics.BitmapFactory
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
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
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.PersonRemove
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.vault.TitledAddLink
import com.hushos.app.data.vault.MyAddLinkEntry
import com.hushos.app.data.trust.GranterTrust
import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.trust.Outgoing
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.trust.opensStill
import com.hushos.app.data.trust.outgoingItems
import com.hushos.app.data.trust.sharedWith
import com.hushos.app.data.trust.shortName
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.ui.text.input.ImeAction
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.trust.SharedByMe
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.Button
import com.hushos.app.ui.drive.StopWords
import com.hushos.app.ui.AccessText
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.OpeningScreen
import com.hushos.app.ui.RestoredFolder
import com.hushos.app.ui.SensitiveClipboard
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.SkeletonRows
import com.hushos.app.ui.subtitleGlyph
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
import com.hushos.app.ui.drive.AskThumbnail
import com.hushos.app.ui.drive.thumbnailKey
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

private fun first(name: String, email: String) = name.trim().split(Regex("\\s+")).firstOrNull { it.isNotEmpty() } ?: email.substringBefore('@')

/* What Stop sharing or Turn off link was asked for: some of an item's people, or one of its links. */
/* What is about to stop. `linked`: a link opens the item too, and goes on doing so for the people taken off it. */
private data class Stopping(val item: Opened, val name: String, val shares: List<OwnedShare>, val link: LinkView?, val linked: Boolean,
                            /* A link that lets people add files, and all the folder has: what it is told apart from. */
                            val adds: TitledAddLink? = null, val among: List<TitledAddLink> = emptyList()) {
    val ofLink: Boolean get() = link != null || adds != null
}

/*
 * Shared, in two halves. With me: what others handed this account, each row
 * saying who and what you can do, with Open, Save a copy and Report in its ⋮
 * sheet. By me: what this account handed out, one row an item, saying everyone who
 * can open it; Stop sharing and Turn off link ask once. A HushOS link someone sent
 * opens from the page's ⋮.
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
    // The same for a folder opened from By me, with its workspace: it may be a family's.
    var openedMine by rememberSaveable { mutableStateOf<Pair<String, String>?>(null) }
    // Kept here, above the folders, so Back leads to the same place in the list.
    val list = rememberLazyListState()
    var pageMenu by remember { mutableStateOf(false) }
    var openingLink by rememberSaveable { mutableStateOf(false) }
    // Saveable, as on Account: a rotation keeps People (and Your twelve words above it) open.
    var people by rememberSaveable { mutableStateOf(false) }
    var byMe by rememberSaveable { mutableStateOf(false) }
    var mine by remember { mutableStateOf<List<SharedByMe>?>(null) }
    var adding by remember { mutableStateOf<List<MyAddLinkEntry>>(emptyList()) }
    var mineFailed by remember { mutableStateOf(false) }
    var received by retain { mutableStateOf<Vault.ShareMount?>(null) }
    // Review on a waiting row (6.7), and the row whose Open is running.
    var review by retain { mutableStateOf<ContactStep?>(null) }
    var waitingOpen by remember { mutableStateOf<String?>(null) }
    var reporting by retain { mutableStateOf<Vault.ShareMount?>(null) }
    var outgoing by retain { mutableStateOf<Outgoing?>(null) }
    var stopping by retain { mutableStateOf<Stopping?>(null) }
    var sharing by retain { mutableStateOf<Opened?>(null) }
    var sending by retain { mutableStateOf<Opened?>(null) }
    // A received item's Rename, Colour, Versions or Info, opened from its sheet.
    var acting by retain { mutableStateOf<Pair<Opened, ItemSheet>?>(null) }
    var reload by remember { mutableStateOf(0) }
    suspend fun loadMine() {
        val adds = try { model.addLinks.mine() } catch (failure: Exception) { failure.rethrowIfCancelled(); null }
        val rows = if (adds == null) null else model.sharedByMe()
        mineFailed = rows == null
        if (rows != null) { adding = adds.orEmpty(); mine = rows }
    }
    // Read again when what this account shares changed (a restore, a change from another device, a share stopped) while it is open.
    LaunchedEffect(byMe, reload, state.accessLoads, model.addLinks.changes) { if (byMe) loadMine() }
    // A link opened from elsewhere (retyped whole on a link that was cut short).
    LaunchedEffect(state.request) {
        val request = state.request ?: return@LaunchedEffect
        if (request.startsWith("link:")) { model.showLink(request.removePrefix("link:")); model.clearRequest() }
        // /app/shared?view=by-me: the By me side, at the top of the tab.
        if (request.startsWith("shared:")) { byMe = request == "shared:true"; model.closeLink(); openedId = null; openedMine = null; list.requestScrollToItem(0); model.clearRequest() }
    }
    model.link?.let { session ->
        LinkBrowser(model, state, session) { model.closeLink() }
        return
    }
    openedId?.let { id ->
        // A shared folder gets the full Files screen: search, select, paste, add, all in the sharer's drive. Its share ended,
        // it is out of the list at once, and the screen it had closes itself and says so.
        val last = remember(id) { arrayOfNulls<Opened>(1) }
        val root = opened?.also { last[0] = it } ?: last[0]
        if (root != null) BrowseScreen(model, state, start = root, onLeave = { openedId = null })
        else {
            // After a restart the shares are listed again before the folder can be found.
            LaunchedEffect(id) { if (state.shares == null) model.refreshShares() }
            LaunchedEffect(state.shares) { if (state.shares != null && opened == null && model.find(id) == null) openedId = null }
            OpeningScreen()
        }
        return
    }
    openedMine?.let { (workspace, id) ->
        RestoredFolder(model, id, workspace, onGone = { openedMine = null }) { folder -> BrowseScreen(model, state, start = folder, onLeave = { openedMine = null }) }
        return
    }
    LaunchedEffect(Unit) { model.refreshShares() }
    // The top folder reads as Files, as everywhere else in the app.
    fun nameOf(item: Opened?) = when { item == null -> "Item outside this drive"; item.id == state.rootId -> "Files"; else -> item.name }
    fun openFile(item: Opened, among: List<Opened>) {
        if (!model.showArchive(item) && !model.showViewer(item, among)) scope.launch { model.open(context, item) }
    }
    fun open(item: Opened) { if (item.isFolder) openedId = item.id else openFile(item, state.shares.orEmpty().mapNotNull { it.root }) }
    fun openMine(item: Opened, among: List<Outgoing>) { if (item.isFolder) openedMine = item.node.workspaceId to item.id else openFile(item, among.mapNotNull { it.item }) }
    Scaffold(contentWindowInsets = WindowInsets(0), containerColor = alpine.ground, topBar = {
        DestinationBar("Shared") {
            TextButton(onClick = { people = true }) {
                Icon(Icons.Outlined.Group, null, modifier = Modifier.size(20.dp)); Spacer(Modifier.size(AlpineSpace.S2))
                // Short on screen; its full name for TalkBack, the place's name everywhere else.
                Text("Contacts")
            }
            Box {
                IconButton(onClick = { pageMenu = true }) { Icon(Icons.Outlined.MoreVert, "More") }
                DropdownMenu(expanded = pageMenu, onDismissRequest = { pageMenu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    DropdownMenuItem(text = { Text("Open a link") }, leadingIcon = { Icon(Icons.Outlined.Link, null) }, onClick = { pageMenu = false; openingLink = true })
                }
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
                LazyColumn(Modifier.fillMaxSize(), state = list) {
                    if (!byMe) {
                        val shares = state.shares
                        when {
                            shares == null && state.sharesFailed -> item(key = "error") {
                                EmptyState("Couldn’t load what’s shared", "Check your connection and try again.", modifier = Modifier.padding(top = 64.dp)) {
                                    Button(onClick = { model.refreshShares() }) { Text("Try again") }
                                }
                            }
                            shares == null -> item(key = "loading") { SkeletonRows(4) }
                            shares.isEmpty() -> item(key = "empty") {
                                EmptyState("Nothing shared with you yet", modifier = Modifier.padding(top = 64.dp))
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
                        when {
                            rows == null && mineFailed -> item(key = "error") {
                                EmptyState("Couldn’t load what’s shared", "Check your connection and try again.", modifier = Modifier.padding(top = 64.dp)) {
                                    Button(onClick = { reload++ }) { Text("Try again") }
                                }
                            }
                            rows == null -> item(key = "loading") { SkeletonRows(4) }
                            rows.isEmpty() && adding.isEmpty() -> item(key = "empty") { EmptyState("You haven’t shared anything yet", modifier = Modifier.padding(top = 64.dp)) }
                            else -> {
                                val given = outgoingItems(rows, adding)
                                items(given, key = { it.id }) { row ->
                                    OutgoingRow(model, state, row, nameOf(row.item), onOpen = { row.item?.let { openMine(it, given) } }, onMore = { outgoing = row })
                                }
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
                            received = null; model.setKeptDownloaded(root, false)
                        } else SheetRow("Keep on this phone", Icons.Outlined.DownloadForOffline) { received = null; model.setKeptDownloaded(root, true) }
                    }
                    if (can.item.saveCopy) SheetRow("Save a copy to My files", Icons.Outlined.LibraryAdd) { received = null; model.saveCopy(listOf(root)) }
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
        val item = row.item ?: return@let
        val name = nameOf(item)
        fun ask(shares: List<OwnedShare>, link: LinkView? = null) { outgoing = null; stopping = Stopping(item, name, shares, link, linked = row.links.any { opensStill(it) }) }
        // " “Photos”", or " · can add files · not used yet · ends 22 Jan": which of them, where the item has another or it has a title.
        fun addsWith(entry: TitledAddLink): String = when {
            !entry.title.isNullOrEmpty() && row.adding.count { it.title == entry.title } == 1 -> " “${entry.title}”"
            row.links.size + row.adding.size == 1 -> ""
            else -> " · " + AddLinkWords.describe(entry.link, titled = true, apart = AddLinkWords.tellApart(entry, row.adding)).replaceFirstChar { it.lowercase() }
        }
        val several = row.links.size + row.adding.size > 1
        Sheet(onDismissRequest = { outgoing = null }) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S4)) {
                // Everyone, not the row's first two: this is where the whole of it is read.
                ItemHeader(model, state, item, subtitle = sharedWith(row.shares, row.links, row.adding, most = Int.MAX_VALUE, day = ::longDate), open = row.anyLink())
                HorizontalDivider(color = alpine.divider)
                for (link in row.links) SheetRow(if (!several) "Copy link" else "Copy link · ${linkIs(link)}", Icons.Outlined.Link) {
                    outgoing = null
                    scope.launch {
                        val url = model.linkUrl(link, item)
                        if (url != null) {
                            SensitiveClipboard.copy(context, "HushOS link", url)
                            model.notify("Link copied. Anyone with it can view “$name”.")
                        } else model.notify("This link can’t be shown again. Turn it off and make a new one.")
                    }
                }
                for (entry in row.adding) SheetRow("Copy link${addsWith(entry)}", Icons.Outlined.Link) {
                    outgoing = null
                    scope.launch {
                        try {
                            SensitiveClipboard.copy(context, "HushOS link", model.addLinks.urlOf(entry.link, item.node.workspaceId))
                            model.notify("Link copied. Anyone with it can add files to “$name”${addsUntil(entry.link)}.")
                        } catch (failure: Exception) { failure.rethrowIfCancelled(); model.notify("Couldn’t copy the link. ${model.addLinks.say(failure)}") }
                    }
                }
                SheetRow("Who can open", Icons.Outlined.Group) { outgoing = null; sharing = item }
                if (!item.isFolder) SheetRow("Send a copy", Icons.AutoMirrored.Outlined.Send) { outgoing = null; sending = item }
                HorizontalDivider(Modifier.padding(horizontal = AlpineSpace.S4), color = alpine.divider)
                for (share in row.shares) SheetRow("Stop sharing with ${shortName(share, row.shares)}", Icons.Outlined.PersonRemove, danger = true) { ask(listOf(share)) }
                if (row.shares.size > 1) SheetRow("Stop sharing with these people", Icons.Outlined.PersonRemove, danger = true) { ask(row.shares) }
                for (link in row.links) SheetRow(if (!several) "Turn off link" else "Turn off link · ${linkIs(link)}", Icons.Outlined.LinkOff, danger = true) { ask(emptyList(), link) }
                for (entry in row.adding) SheetRow("Turn off link${addsWith(entry)}", Icons.Outlined.LinkOff, danger = true) {
                    outgoing = null; stopping = Stopping(item, name, emptyList(), null, linked = false, adds = entry, among = row.adding)
                }
            }
        }
    }
    stopping?.let { row ->
        val item = row.item
        val who = names(row.shares.map { it.granteeName.ifEmpty { it.granteeEmail } })
        AlertDialog(
            onDismissRequest = { stopping = null },
            title = { Text(if (row.ofLink) "Turn off this link?" else "Stop sharing “${row.name}”?") },
            text = { Text(when {
                row.adds != null -> "Nobody can add files to “${row.name}” with ${AddLinkWords.which(row.adds.title, apart = AddLinkWords.tellApart(row.adds, row.among))} any more. What it brought stays."
                row.link != null -> "It stops working for everyone who has it."
                row.linked -> "Anyone with the link can still open it, $who too. Turn off the link to stop that."
                else -> "$who can’t open it any more. Copies they downloaded stay with them."
            }) },
            confirmButton = { TextButton(onClick = {
                stopping = null
                // What it brought stays: to undo that too is offered in the folder's sheet, also after this.
                if (row.adds != null) scope.launch { model.addLinks.end(row.adds.id, item, undo = null, ended = false) }
                else scope.launch {
                    val current = model.item(item.id) ?: item
                    val stop = if (row.link != null) model.revokeLink(row.link, current) else model.revokeShares(row.shares, current)
                    val ok = stop == StopWords.Stop.DONE
                    // A refusal was said in its own words already (the alert); the notice is for one that couldn't be sent.
                    if (ok || (stop == StopWords.Stop.FAILED && model.state.value.error == null)) model.notify(when {
                        !ok && row.link != null -> "Couldn’t turn the link off. Check your connection and try again."
                        !ok -> "Couldn’t stop sharing. Check your connection and try again."
                        row.link != null -> "Link turned off"
                        row.linked -> "Sharing stopped. The link still works."
                        else -> "$who can’t open “${row.name}” any more"
                    })
                    // By me reads its list again when the answer changed (accessLoads).
                    model.refreshAccess()
                }
            }) { Text(if (row.ofLink) "Turn off link" else "Stop sharing", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { stopping = null }) { Text("Cancel") } },
        )
    }
    if (people) PeopleSheet(model, state) { people = false }
    if (openingLink) OpenLinkSheet(open = { openingLink = false; model.showLink(it) }) { openingLink = false }
    sending?.let { item -> SendCopy(model, state, listOf(item)) { sending = null } }
    sharing?.let { item -> ShareSheet(model, state, item) { sharing = null; model.refreshAccess() } }
}

/* Which link, where an item has several: "opened 3 times · ends 12 October". */
private fun linkIs(link: LinkView): String = describeLink(link).replaceFirstChar { it.lowercase() }

/* Open a link someone sent: typed or pasted, then its page. The link carries its key, so it stays in memory only, never in the saved-state bundle the system writes to disk. */
@Composable
private fun OpenLinkSheet(open: (String) -> Unit, dismiss: () -> Unit) {
    val context = LocalContext.current
    var text by retain { mutableStateOf("") }
    val go = { if (text.contains("/s/")) open(text.trim()) }
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
            Text("Open a link", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(
                value = text, onValueChange = { text = it }, singleLine = true, label = { Text("HushOS link") },
                trailingIcon = { TextButton(onClick = { pasted(context)?.let { text = it } }, modifier = Modifier.padding(end = AlpineSpace.S1)) { Text("Paste") } },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go), keyboardActions = KeyboardActions(onGo = { go() }),
                modifier = Modifier.fillMaxWidth(),
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2, Alignment.End), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = dismiss) { Text("Cancel") }
                Button(enabled = text.contains("/s/"), onClick = go) { Text("Open") }
            }
        }
    }
}

/* What is on the clipboard as text, read only when Paste is pressed. */
private fun pasted(context: android.content.Context): String? =
    runCatching { context.getSystemService(android.content.ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim() }.getOrNull()?.ifEmpty { null }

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
    AskThumbnail(model, state, root)
    val thumbnail = state.thumbnails[thumbnailKey(root)]
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).combinedClickable(onClickLabel = "Open", onClick = onOpen, onLongClick = onMore).padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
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
                // Marked when it is on this phone, as Files marks its own (ItemLine).
                val line = androidx.compose.ui.text.buildAnnotatedString {
                    if (model.keptMark(root, state)) { appendInlineContent("phone", "Kept on this phone, "); append("\u00A0") }
                    append("${com.hushos.app.data.families.receivedFrom(mount.share)} · ${if (mount.share.role == "editor") "can edit" else "can view"}")
                }
                Text(line, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, inlineContent = mapOf("phone" to subtitleGlyph(Icons.Outlined.Smartphone, alpine.inkMuted)))
            }
        }
        if (state.opening[root.id] != null) androidx.compose.material3.CircularProgressIndicator(modifier = Modifier.padding(horizontal = 13.dp).size(22.dp), strokeWidth = 2.5.dp)
        else IconButton(onClick = onMore) { Icon(Icons.Outlined.MoreVert, "More for ${root.name}", tint = alpine.inkMuted) }
    }
}

/* Something this account shared: everyone who can open it, the link icon before it while a link is on. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OutgoingRow(model: DriveViewModel, state: DriveState, row: Outgoing, name: String, onOpen: () -> Unit, onMore: () -> Unit) {
    val alpine = Alpine.colors
    val item = row.item
    item?.let { AskThumbnail(model, state, it) }
    val thumbnail = item?.let { state.thumbnails[thumbnailKey(it)] }
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).combinedClickable(enabled = item != null, onClickLabel = "Open", onClick = onOpen, onLongClick = onMore).padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { if (item != null) Mark(item, bitmap) else Icon(Icons.Outlined.Link, null, tint = alpine.inkMuted) }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp)) {
            val large = androidx.compose.ui.platform.LocalDensity.current.fontScale >= 1.5f
            Text(name, style = MaterialTheme.typography.bodyLarge, maxLines = if (large) 2 else 1, overflow = TextOverflow.Ellipsis)
            // Never cut short at the largest text sizes: this is who can see it.
            AccessText(sharedWith(row.shares, row.links, row.adding, day = ::longDate), linked = row.anyLink(), maxLines = if (large) Int.MAX_VALUE else 2)
        }
        if (item != null && state.opening[item.id] != null) androidx.compose.material3.CircularProgressIndicator(modifier = Modifier.padding(horizontal = 13.dp).size(22.dp), strokeWidth = 2.5.dp)
        else if (item != null) IconButton(onClick = onMore) { Icon(Icons.Outlined.MoreVert, "More for $name", tint = alpine.inkMuted) }
    }
}
