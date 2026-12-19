package com.hushos.app.ui.drive

import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Transform
import androidx.compose.runtime.retain.retain
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.LibraryAdd
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.automirrored.outlined.DriveFileMove
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LargeTopAppBar
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberTopAppBarState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.AccessBanner
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.AlpineChip
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.LocalFootBars
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.OpeningScreen
import com.hushos.app.ui.PasteBar
import com.hushos.app.ui.SkeletonRows
import com.hushos.app.ui.TagDot
import com.hushos.app.ui.families.FamilyFolderScreen
import com.hushos.app.ui.families.FamilyPage
import com.hushos.app.ui.families.FamilyPart
import com.hushos.app.ui.families.FamilyPlaceRow
import com.hushos.app.ui.families.FamilyProblem
import com.hushos.app.ui.families.FamilyRoute
import com.hushos.app.ui.openWith
import com.hushos.app.ui.rememberSavedItem
import com.hushos.app.ui.sharing.ShareSheet
import com.hushos.app.ui.sharing.bannerText
import com.hushos.app.ui.sharing.sharedAbove
import com.hushos.app.ui.sortItems
import com.hushos.app.ui.sortLabel
import com.hushos.app.ui.viewers.ConvertSheet
import com.hushos.app.ui.viewers.ConvertImagesSheet
import com.hushos.app.ui.viewers.ImagesPdfSheet
import com.hushos.app.ui.viewers.PdfPagesSheet
import com.hushos.tokens.AlpineSpace
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.launch

/* What "Name", "Changed", "Size" and "Kind" mean in each direction, said in words. */
private fun direction(key: String, ascending: Boolean) = when (key) {
    "modified" -> if (ascending) "Oldest first" else "Newest first"
    "size" -> if (ascending) "Smallest" else "Largest"
    else -> if (ascending) "A to Z" else "Z to A"
}

/*
 * Files: this person's own folders, with their family above them at the top (FamilyPlaceRow), and the family's folders and
 * settings in the same tab. Back from each goes to the one that opened it.
 */
@Composable
fun FilesScreen(model: DriveViewModel, state: DriveState) {
    var familyRoute by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(state.request) {
        val request = state.request ?: return@LaunchedEffect
        // A family to open (an invitation joined, or "Open Lindqvist family"): its folders, as its row opens them.
        if (request.startsWith("family:")) { familyRoute = FamilyRoute.Folders(request.removePrefix("family:")).save(); model.clearRequest() }
        // A folder of this person's own: BrowseScreen takes the request once it is back on screen.
        else if (request.startsWith("files:")) familyRoute = null
    }
    when (val route = FamilyRoute.of(familyRoute)) {
        is FamilyRoute.Folders -> FamilyPage(model, route.groupId, FamilyPart.FOLDERS, onLeft = { familyRoute = null },
            openFolder = { familyRoute = FamilyRoute.Folder(route.groupId, it.id, it.workspaceId).save() },
            openSettings = { familyRoute = FamilyRoute.Settings(route.groupId).save() }) { familyRoute = null }
        is FamilyRoute.Settings -> FamilyPage(model, route.groupId, FamilyPart.SETTINGS, onLeft = { familyRoute = null }) { familyRoute = FamilyRoute.Folders(route.groupId).save() }
        is FamilyRoute.Folder -> FamilyFolderScreen(model, state, route.groupId, route.rootId, route.workspaceId) { familyRoute = FamilyRoute.Folders(route.groupId).save() }
        null -> BrowseScreen(model, state, takesLinks = true, openFamily = { familyRoute = FamilyRoute.Folders(it).save() })
    }
}

/*
 * Files: the top folder under one header row, each folder
 * pushed on a simple stack, a sort button over the list, Trash at the bottom of
 * long-press to select, ⋮ for the item sheet, and the + menu.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BrowseScreen(model: DriveViewModel, state: DriveState, start: Opened? = null, onLeave: (() -> Unit)? = null, takesLinks: Boolean = false, openFamily: ((String) -> Unit)? = null) {
    val alpine = Alpine.colors
    // With `start` the screen opens on that folder (a shared one, or one from Home's Recent) and Back leaves through `onLeave`.
    // The folders opened, saved as ids only (never names or keys), so a rotation, a theme or font change,
    // or the system stopping the app in the background brings you back to the same folder. After a restart
    // the ids are found again from the catalogue; until then the screen shows that it is opening.
    var savedStack by rememberSaveable(start?.id) { mutableStateOf<List<String>>(emptyList()) }
    // A family folder's rows a removal or a refusal took away are found again from what the families hold in memory, so a
    // fold or a rotation keeps the nested folder on screen, still saying so.
    // A family's folders are found again in that family's workspace only (the start's), never by id alone.
    val familySpace = start?.takeIf { model.families.isFamilyItem(it) }?.node?.workspaceId
    fun found(id: String): Opened? =
        if (familySpace != null) model.currentVault?.item(familySpace, id) ?: model.families.heldFolder(familySpace, id) else model.item(id)
    val stack = remember(start?.id) {
        mutableStateListOf<Opened>().apply {
            start?.let { add(it) }
            for (id in savedStack.drop(size)) add(found(id) ?: break)
        }
    }
    var restoring by remember(start?.id) { mutableStateOf(stack.size < savedStack.size) }
    LaunchedEffect(start?.id) {
        if (restoring) {
            for (id in savedStack.drop(stack.size)) stack.add((if (familySpace != null) found(id) else model.find(id)) ?: break)
            restoring = false
        }
        androidx.compose.runtime.snapshotFlow { stack.map { it.id } }.collect {
            if (restoring) return@collect
            savedStack = it
            // A family folder's way down, kept beside the drive (in memory, never saved) for a fold after a removal.
            if (stack.firstOrNull()?.let(model.families::isFamilyItem) == true) model.families.holdStack(stack.toList())
        }
    }
    if (restoring) {
        OpeningScreen()
        return
    }
    val current = stack.lastOrNull()
    val folderId = current?.id ?: state.rootId
    val isTop = current == null
    val floor = if (start != null) 1 else 0
    val folderName = current?.name ?: "Files"
    // A family folder (FamiliesModel) shows its family's words and checks its family again while browsing; what it offers is
    // its capabilities' (`can`), as for any folder. A folder of a family this account was removed from has nothing to search.
    val family = folderId != null && model.families.isFamilyFolder(folderId)
    // The tag list the folder on screen is tagged from: a family folder's own (the family's), or this account's.
    // A family folder's list before it is read (or one that didn't open) has no tags to filter by: never this account's.
    val tagList = current?.node?.workspaceId?.let { state.tagsIn(it) ?: com.hushos.app.data.drive.TagRegistry.empty() } ?: state.tags
    val familyProblem = folderId?.let { model.families.problems[it] }
    val removed = familyProblem == FamilyProblem.Removed
    var fabOpen by rememberSaveable { mutableStateOf(false) }
    DisposableEffect(fabOpen) {
        model.addMenu(fabOpen)
        onDispose { if (fabOpen) model.addMenu(false) }
    }
    // An open item sheet, saved as the item's id and which sheet, and found again after a restore.
    var savedSheet by rememberSaveable { mutableStateOf<String?>(null) }
    var sheetFor by remember { mutableStateOf(savedSheet?.split('|')?.let { (id, sheet) -> found(id)?.let { it to ItemSheet.valueOf(sheet) } }) }
    LaunchedEffect(sheetFor) { savedSheet = sheetFor?.let { (item, sheet) -> "${item.id}|${sheet.name}" } }
    // Opened by a long press on a tile: the sheet then starts with Select, the grid's only way into selecting from an item.
    var sheetSelects by rememberSaveable { mutableStateOf(false) }
    // The share sheet (from a row or the folder's who-can-open marker), saved by id so it survives a restart.
    var sharing by rememberSavedItem(model)
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val add = addInto(model, state, folderId, folderName)

    LaunchedEffect(Unit) { model.loadRoot(); model.refreshTags(); model.refreshAccess(); model.refreshOffline() }
    suspend fun openLinked(request: String) {
        val (folder, preview) = request.removePrefix("files:").split(":").let { it[0] to it.getOrElse(1) { "" } }
        val target = if (folder.isEmpty()) null else model.find(folder)
        if (folder.isNotEmpty() && (target == null || !target.isFolder)) { model.notify("This isn’t available any more."); return }
        val chain = ArrayList<Opened>()
        var cursor = target
        while (cursor != null && cursor.node.parentId != null && chain.size < 256) { chain.add(0, cursor); cursor = cursor.node.parentId?.let { model.find(it) } }
        stack.clear(); stack.addAll(chain)
        if (preview.isNotEmpty()) {
            val file = model.find(preview)
            if (file == null || file.isFolder) model.notify("This isn’t available any more.")
            else if (!model.showArchive(file) && !model.showViewer(file, emptyList())) model.downloadOpened(file)?.let { (uri, opened) -> openWith(context, uri, mimeOf(opened), model, opened.name, opened.id, opened.node.workspaceId) }
        }
    }

    // A link to a folder (and maybe a file in it): the folders down to it go on the stack, then the file opens.
    if (takesLinks) LaunchedEffect(state.request) {
        val request = state.request?.takeIf { it.startsWith("files:") } ?: return@LaunchedEffect
        // Cleared first, then worked on in the screen's scope: clearing restarts this effect, which would cancel it.
        model.clearRequest()
        scope.launch {
            openLinked(request)
            // A launcher shortcut's action, in the folder just opened: the + menu's own.
            when (model.takeShortcut()) {
                "UPLOAD_FILES" -> add.pickFiles()
                "UPLOAD_PHOTOS" -> add.pickPhotos()
                "NEW_FOLDER" -> add.newFolder()
            }
        }
    }
    LaunchedEffect(state.unreachable) { if (!state.unreachable) model.refreshAccess() }
    // Whenever the folder on screen has no rows and nobody is fetching them (opened, or dropped by
    // something else), fetch them: a list must never wait on a reload nobody started.
    val missing = needsLoad(folderId, state.folders, state.loading, state.failedFolders)
    LaunchedEffect(folderId, missing, familyProblem) { if (missing && familyProblem == null && folderId != null) model.refresh(folderId) }
    // A family folder checks its family again while browsing when the last check is a few minutes old; its rows are judged
    // by the family's member list.
    LaunchedEffect(folderId, family) { if (family && folderId != null) model.families.refreshIfStale(folderId, 180_000) }
    LaunchedEffect(isTop) { if (isTop) model.refreshStorage() }
    // The family, above this person's own files at the top of Files, whatever the list below shows.
    val places = if (isTop && openFamily != null) model.families.list.orEmpty() else emptyList()
    // Who waits to be let in, for the count on the family's row: while Files' top is on screen, as often as the web asks.
    val managed = places.map { it.id }.filter(model.families::manages)
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(managed, lifecycle) {
        if (managed.isNotEmpty()) lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.RESUMED) {
            while (true) { managed.forEach { model.families.countWaiting(it) }; kotlinx.coroutines.delay(60_000) }
        }
    }
    var query by rememberSaveable { mutableStateOf("") }
    var tagFilter by rememberSaveable { mutableStateOf<String?>(null) }
    // Kept across a rotation, as the pending Move to Trash it may belong to is.
    var picked by rememberSaveable(stateSaver = listSaver<Set<String>, String>(save = { it.toList() }, restore = { it.toSet() })) { mutableStateOf(emptySet()) }
    var selecting by rememberSaveable { mutableStateOf(false) }
    // A Move to Trash of this selection under way (the view model holds it): the bar stays, pending,
    // with the selection, until the last request answers; then the selection ends.
    val trashing = picked.any { it in state.trashing }
    var awaitingTrash by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(trashing) {
        if (trashing) awaitingTrash = true
        else if (awaitingTrash) { awaitingTrash = false; picked = emptySet(); selecting = false }
    }
    val clearSelection = { if (!trashing) { picked = emptySet(); selecting = false } }
    var movingMany by retain { mutableStateOf<List<Opened>?>(null) }
    var sendingMany by retain { mutableStateOf<List<Opened>?>(null) }
    // Convert's choices, then One PDF, for the selection.
    var convertingMany by retain { mutableStateOf<List<Opened>?>(null) }
    var pdfMany by retain { mutableStateOf<List<Opened>?>(null) }
    var convertMany by retain { mutableStateOf<List<Opened>?>(null) }
    var pagesMany by retain { mutableStateOf<List<Opened>?>(null) }
    var compressingMany by retain { mutableStateOf<List<Opened>?>(null) }
    var taggingMany by retain { mutableStateOf<List<Opened>?>(null) }
    var colouringMany by retain { mutableStateOf<List<Opened>?>(null) }
    var unreadFor by retain { mutableStateOf<com.hushos.app.data.drive.NodeView?>(null) }
    var selectMenu by remember { mutableStateOf(false) }
    var folderMenu by remember { mutableStateOf(false) }
    BackHandler(enabled = stack.size > floor || onLeave != null) { if (stack.size > floor) stack.removeAt(stack.lastIndex) else onLeave?.invoke() }
    BackHandler(enabled = selecting) { clearSelection() }
    // Declared last so it wins: Back closes the add menu before it leaves a folder or the app.
    BackHandler(enabled = fabOpen) { fabOpen = false }

    // How this drive's lists are ordered, kept across launches; folders always come first.
    val prefs = context.getSharedPreferences("files", android.content.Context.MODE_PRIVATE)
    var sortKey by rememberSaveable { mutableStateOf(prefs.getString("sortKey", "name") ?: "name") }
    var sortAscending by rememberSaveable { mutableStateOf(prefs.getBoolean("sortAscending", true)) }
    var sortMenu by remember { mutableStateOf(false) }
    // Rows or tiles, one choice for every folder on this phone.
    var view by rememberSaveable { mutableStateOf(prefs.getString("files.view", "list") ?: "list") }
    // A tag filter and a search belong to the folder they were set in; opening another folder starts clear.
    var filteredIn by rememberSaveable { mutableStateOf(folderId) }
    LaunchedEffect(folderId) { if (filteredIn != folderId) { filteredIn = folderId; tagFilter = null; query = ""; clearSelection() } }
    val listState = key(folderId) { rememberLazyListState() }
    // A new order starts at the top, once the list holds it; scrolling earlier would still follow the anchored row.
    var sortSeen by remember { mutableStateOf(sortKey to sortAscending) }
    LaunchedEffect(sortKey, sortAscending) {
        if (sortSeen != (sortKey to sortAscending)) { sortSeen = sortKey to sortAscending; listState.scrollToItem(0) }
    }
    val here = folderId?.let { state.folders[it] } ?: emptyList()
    val loaded = folderId != null && state.folders.containsKey(folderId)
    // What is in the folder and doesn't open here: shown after the rest, and never among what can be picked or opened.
    val unread = folderId?.takeIf { loaded }?.let { state.unread[it] }.orEmpty()
    // What is on its way into the folder (a new folder, a queued upload): drawn after its rows, and never picked or opened.
    val pending = folderId?.let { state.pendingIn(it) }.orEmpty()
    // Folders made here while the folder's first listing is still out: drawn over its loading rows, with what is pending.
    val ahead = folderId?.let { state.aheadOfFirst(it) }.orEmpty()
    val words = query.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    // Sorted once per change of the folder's rows or the order, not on every recomposition (a pick,
    // a menu): a few thousand names take milliseconds to sort.
    val sorted = remember(here, sortKey, sortAscending) { sortItems(here, sortKey, sortAscending) }
    // "Search in {folder}" looks through everything below this folder, not the whole drive.
    val unfiltered = if (words.isEmpty()) sorted
        else model.searchable().filter { item -> folderId != null && item.id != folderId && words.all { item.name.lowercase().contains(it) } && isBelow(model, item, folderId) }
            .sortedWith(com.hushos.app.data.drive.NameOrder.rows)
    val items = tagFilter?.let { id -> unfiltered.filter { it.id in tagList.nodesWith(id) } } ?: unfiltered
    // The top folder's rows on screen: the drive's first rows, if Files is where it opened (OpenMarks).
    val rootShown = folderId != null && folderId == state.rootId && items.isNotEmpty()
    LaunchedEffect(rootShown) { if (rootShown) OpenMarks.firstRows("Files") }
    // Search results stay rows whatever the choice: each needs its "In …" line.
    val grid = view == "grid" && words.isEmpty()
    // What is picked, as the list shows it (sorted, filtered, search results from folders below included): what the bar counts
    // and every action takes, in this order. A picked row a search or a tag hides is not acted on until it shows again.
    // Images from more than one folder are refused whole by the sheet, never converted in part.
    val chosen = items.filter { it.id in picked }
    // The same for what takes a folder whole: nothing picked inside a folder that is picked too.
    fun whole() = withoutInside(chosen) { item -> item.node.parentId?.let { model.itemIn(item.node.workspaceId, it) } }
    // What this folder offers (docs/folder-capabilities.md), and what the selection does: only what every item in it may.
    // Nothing else on this screen turns an action on or off.
    val folderPlace = (current ?: state.rootId?.let { model.item(it) })?.let { placeOf(model, state, it, inside = true) } ?: FolderPlace.Mine(known = false)
    val can = FolderCapabilities.of(folderPlace)
    // The selection's own: each chosen item by its own place, never by what the folder on screen takes beside itself.
    val picks = FolderCapabilities.forSelection(folderPlace, chosen.map { placeOf(model, state, it) })
    val clip = state.clipboard
    // A folder that takes nothing here keeps the bar (the clipboard and its Clear), with why it can't paste.
    val pasteProblem = if (clip != null && folderId != null) (if (can.add) model.pasteProblem(folderId) else "You can’t add to this folder") else null
    val pasteText = clip?.first?.let { if (it.size == 1) "Paste “${it[0].name}” here" else "Paste ${it.size} items here" }
    val showPaste = clip != null && !selecting && folderId != null && !removed

    // Per folder: a bar hidden by scrolling one folder must not stay hidden in the next, where an empty
    // list cannot scroll to bring it (and its back arrow) back.
    val scroll = TopAppBarDefaults.enterAlwaysScrollBehavior(key(folderId) { rememberTopAppBarState() })
    Scaffold(
        contentWindowInsets = WindowInsets(0),
        containerColor = alpine.ground,
        modifier = Modifier.nestedScroll(scroll.nestedScrollConnection),
        topBar = {
            if (selecting) {
                // The contextual bar: the same actions, in the same order, as iOS and the web.
                TopAppBar(
                    // While a Move to Trash runs its rows leave the list one by one: the count stays the selection's.
                    title = { Text("${if (trashing) picked.size else chosen.size} selected") },
                    navigationIcon = { IconButton(enabled = !trashing, onClick = clearSelection) { Icon(Icons.Outlined.Close, "Clear selection") } },
                    actions = {
                        val one = chosen.singleOrNull()
                        // Each icon says what it does, aloud and on a long press.
                        if (can.share) Labelled("Share") { IconButton(enabled = one != null && picks.share && !trashing, onClick = { sharing = one }) { Icon(Icons.Outlined.Share, "Share") } }
                        if (can.change) Labelled("Move") { IconButton(enabled = chosen.isNotEmpty() && picks.change && !trashing, onClick = { movingMany = whole() }) { Icon(Icons.AutoMirrored.Outlined.DriveFileMove, "Move") } }
                        if (can.copy) Labelled("Copy") { IconButton(enabled = chosen.isNotEmpty() && picks.copy && !trashing, onClick = { /* The paste bar is the confirmation: no notice over it. */ model.copy(whole()); clearSelection() }) { Icon(Icons.Outlined.ContentCopy, "Copy") } }
                        // While it runs, the same slot holds a ring the icon's size, so nothing in the bar moves.
                        if (can.change) Labelled(if (trashing) "Moving to Trash" else "Move to Trash") {
                            IconButton(enabled = chosen.isNotEmpty() && picks.change && !trashing, onClick = { model.trashAll(whole()) }) {
                                if (trashing) androidx.compose.material3.CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                                else Icon(Icons.Outlined.Delete, "Move to Trash")
                            }
                        }
                        Box {
                            IconButton(enabled = !trashing, onClick = { selectMenu = true }) { Icon(Icons.Outlined.MoreVert, "More") }
                            DropdownMenu(expanded = selectMenu, onDismissRequest = { selectMenu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                                // Several files go out together; folders can't be sent.
                                if (can.open) DropdownMenuItem(text = { Text("Send a copy") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Send, null) }, enabled = chosen.isNotEmpty() && picks.open && chosen.none { it.isFolder },
                                    onClick = { selectMenu = false; sendingMany = chosen; clearSelection() })
                                if (can.change) DropdownMenuItem(text = { Text("Rename") }, leadingIcon = { Icon(Icons.Outlined.Edit, null) }, enabled = one != null && picks.change,
                                    onClick = { selectMenu = false; one?.let { sheetSelects = false; sheetFor = it to ItemSheet.RENAME }; clearSelection() })
                                if (can.tags) DropdownMenuItem(text = { Text("Tags") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Label, null) }, enabled = chosen.isNotEmpty() && picks.tags,
                                    onClick = { selectMenu = false; taggingMany = chosen; clearSelection() })
                                if (picks.editTools) DropdownMenuItem(text = { Text("Convert") }, leadingIcon = { Icon(Icons.Outlined.Transform, null) },
                                    enabled = chosen.isNotEmpty() && chosen.all { com.hushos.app.data.transfers.ImagesPdf.takes(it) && capabilitiesOf(model, state, it).editTools },
                                    onClick = { selectMenu = false; convertingMany = chosen; clearSelection() })
                                if (picks.editTools) DropdownMenuItem(text = { Text("Edit pages") }, leadingIcon = { Icon(Icons.Outlined.Layers, null) },
                                    enabled = chosen.isNotEmpty() && chosen.all { com.hushos.app.data.transfers.PdfPages.takes(it) && capabilitiesOf(model, state, it).editTools },
                                    onClick = { selectMenu = false; pagesMany = chosen; clearSelection() })
                                // Extract: one zip, into a new folder beside it.
                                if (picks.editTools) DropdownMenuItem(text = { Text("Extract") }, leadingIcon = { Icon(Icons.Outlined.Unarchive, null) },
                                    enabled = one != null && com.hushos.app.data.transfers.Extract.takes(one) && picks.editTools,
                                    onClick = { selectMenu = false; one?.let { sheetSelects = false; sheetFor = it to ItemSheet.EXTRACT }; clearSelection() })
                                // Compress: the selection into a zip beside it.
                                if (picks.editTools) DropdownMenuItem(text = { Text("Compress") }, leadingIcon = { Icon(Icons.Outlined.FolderZip, null) },
                                    enabled = com.hushos.app.data.transfers.Compress.takes(chosen) && picks.editTools,
                                    onClick = { selectMenu = false; compressingMany = whole(); clearSelection() })
                                if (can.change) DropdownMenuItem(text = { Text("Colour") }, leadingIcon = { Icon(Icons.Outlined.Palette, null) }, enabled = chosen.isNotEmpty() && picks.change && chosen.all { it.isFolder },
                                    onClick = { selectMenu = false; colouringMany = chosen; clearSelection() })
                                if (can.saveCopy) DropdownMenuItem(text = { Text("Save a copy to my files") }, leadingIcon = { Icon(Icons.Outlined.LibraryAdd, null) }, enabled = chosen.isNotEmpty() && picks.saveCopy,
                                    onClick = { selectMenu = false; model.saveCopy(whole()); clearSelection() })
                                val all = items.isNotEmpty() && chosen.size == items.size
                                DropdownMenuItem(text = { Text(if (all) "Deselect all" else "Select all") }, leadingIcon = { Icon(Icons.Outlined.CheckCircleOutline, null) },
                                    enabled = !trashing, onClick = { selectMenu = false; picked = if (all) emptySet() else items.map { it.id }.toSet() })
                            }
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = alpine.tint, scrolledContainerColor = alpine.tint, titleContentColor = alpine.onTint, navigationIconContentColor = alpine.onTint, actionIconContentColor = alpine.onTint),
                )
            } else {
                // One row: back (inside a folder), the title, and the folder's ⋮ menu.
                DestinationBar(
                    if (isTop) "Files" else folderName,
                    onBack = if (isTop) null else ({ if (stack.size > floor) stack.removeAt(stack.lastIndex) else onLeave?.invoke() }),
                    scrollBehavior = scroll,
                ) {
                    // A folder whose items can't be copied or changed here takes no selection (the menu's only item), so no menu.
                    if (can.selects) Box {
                        IconButton(onClick = { folderMenu = true }) { Icon(Icons.Outlined.MoreVert, "More") }
                        DropdownMenu(expanded = folderMenu, onDismissRequest = { folderMenu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                            // Selecting is not an add action, so it lives here (and on a long press), not in the + menu.
                            DropdownMenuItem(text = { Text("Select", style = MaterialTheme.typography.bodyLarge) }, leadingIcon = { Icon(Icons.Outlined.CheckCircleOutline, null) }, enabled = here.isNotEmpty(),
                                onClick = { folderMenu = false; selecting = true })
                        }
                    }
                }
            }
        },
        floatingActionButton = {
            if (!selecting && can.add) AddButton(
                fabOpen, { fabOpen = it }, add, lift = if (showPaste) 80.dp else 0.dp,
                paste = if (clip != null && pasteProblem == null && folderId != null) (if (clip.first.size == 1) "Paste “${clip.first[0].name}”" else "Paste ${clip.first.size} items") to { model.paste(folderId); Unit } else null,
                newFolder = can.newFolder,
            )
        },
    ) { padding ->
        Box(Modifier.padding(padding).fillMaxSize()) {
            // The spinner follows the refresh, not every write: an upload waiting out a dead network must not look like a stuck pull.
            PullToRefreshBox(
                isRefreshing = loaded && folderId in state.loading,
                onRefresh = { folderId?.let { model.refresh(it, pulled = true) }; model.refreshAccess(); if (isTop) { model.refreshStorage(); if (openFamily != null) scope.launch { model.families.refreshFamilies(force = true); managed.forEach { model.families.countWaiting(it) } } } },
                modifier = Modifier.fillMaxSize(),
            ) {
                BoxWithConstraints(Modifier.fillMaxSize()) {
                    val columns = gridColumns(maxWidth)
                    LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = (if (showPaste) 168.dp else 88.dp) + LocalFootBars.current)) {
                        item(key = "header") {
                            Column {
                                // Who can open everything here, once, right under the title, for a folder this account shared (or one
                                // inside it). It stays while searching: the field under it must not move as you type.
                                if (state.unreachable) OfflineCapsule()
                                // Over the sort button, which orders only what is below it.
                                for (place in places) FamilyPlaceRow(model, place, enabled = !selecting) { openFamily?.invoke(place.id) }
                                if (!isTop && !removed) TextField(
                                    value = query, onValueChange = { query = it }, singleLine = true,
                                    placeholder = { Text("Search in $folderName", maxLines = 1) },
                                    leadingIcon = { Icon(Icons.Outlined.Search, null, tint = alpine.ink) },
                                    trailingIcon = { if (query.isNotEmpty()) IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Close, "Clear search") } },
                                    shape = CircleShape,
                                    colors = TextFieldDefaults.colors(
                                        focusedContainerColor = alpine.fill, unfocusedContainerColor = alpine.fill,
                                        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, disabledIndicatorColor = Color.Transparent,
                                        unfocusedPlaceholderColor = alpine.inkMuted, focusedPlaceholderColor = alpine.inkMuted,
                                    ),
                                    modifier = Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S4, bottom = AlpineSpace.S3)
                                        .then(if (alpine.high) Modifier.border(1.dp, alpine.field, CircleShape) else Modifier),
                                )
                                // Who can open everything here, once, for a folder this account shared (or one inside it).
                                val access = state.access
                                val own = state.rootId?.let { model.item(it) }?.node?.workspaceId
                                val shown = current ?: state.rootId?.let { model.item(it) }
                                if (shown != null && access != null && shown.node.workspaceId == own && words.isEmpty()) {
                                    sharedAbove(model, access, shown, self = true)?.let { (folder, who) -> AccessBanner(bannerText(who), onManage = { sharing = folder }, linked = who.links > 0) }
                                }
                                if (words.isEmpty() && loaded && (here.isNotEmpty() || tagFilter != null)) Row(
                                    Modifier.fillMaxWidth().height(48.dp).padding(horizontal = AlpineSpace.S2),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Box {
                                        Row(
                                            Modifier.height(36.dp).background(Color.Transparent, CircleShape).clickable(role = Role.Button) { sortMenu = true }
                                                .semantics { contentDescription = "View, sort and show only. ${if (view == "grid") "Grid" else "List"}, sorted by ${sortLabel(sortKey)}, ${direction(sortKey, sortAscending)}" }
                                                .padding(horizontal = AlpineSpace.S3),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Icon(Icons.Outlined.SwapVert, null, tint = alpine.ink, modifier = Modifier.size(18.dp))
                                            Text(sortLabel(sortKey), style = MaterialTheme.typography.labelLarge, color = alpine.ink, modifier = Modifier.padding(horizontal = 6.dp))
                                            Icon(if (sortAscending) Icons.Outlined.ArrowUpward else Icons.Outlined.ArrowDownward, null, tint = alpine.inkMuted, modifier = Modifier.size(16.dp))
                                        }
                                        SortMenu(
                                            expanded = sortMenu, dismiss = { sortMenu = false }, view = view, sortKey = sortKey, ascending = sortAscending,
                                            onView = { choice -> view = choice; prefs.edit().putString("files.view", choice).apply(); sortMenu = false },
                                            tags = tagList.tags.filter { tag -> here.any { it.id in tagList.nodesWith(tag.id) } }, tagFilter = tagFilter,
                                            onSort = { key ->
                                                if (key == sortKey) sortAscending = !sortAscending else { sortKey = key; sortAscending = key == "name" || key == "kind" }
                                                prefs.edit().putString("sortKey", sortKey).putBoolean("sortAscending", sortAscending).apply()
                                                sortMenu = false
                                            },
                                            onTag = { id -> tagFilter = if (tagFilter == id) null else id; sortMenu = false },
                                        )
                                    }
                                    tagList.tags.firstOrNull { it.id == tagFilter }?.let { tag ->
                                        // The filter says so where the rows are, so a shorter list never looks like missing files.
                                        AlpineChip(tag.name, selected = true, onClick = { tagFilter = null })
                                        Spacer(Modifier.weight(1f))
                                        TextButton(onClick = { tagFilter = null }) { Text("Show all") }
                                    }
                                }
                            }
                        }
                        // Never over a family's words (removed, refused, couldn't open): what was written there isn't drawn.
                        if (!loaded && words.isEmpty() && folderId !in state.failedFolders && !removed && familyProblem == null) {
                            items(ahead, key = { "ahead:" + it.id }) { made ->
                                NodeRow(model, state, made, onClick = { if (made.isFolder) { query = ""; stack.add(made) } }, onLongClick = {})
                            }
                            items(pending, key = { "pending:" + it.key }) { PendingNodeRow(it) }
                        }
                        when {
                            // The web's words for a family space someone was removed from (family-space.tsx).
                            removed -> item(key = "removed") {
                                EmptyState("You’re not in this family", "It may have ended, or someone removed you.", modifier = Modifier.padding(top = 96.dp))
                            }
                            familyProblem is FamilyProblem.Words && here.isEmpty() -> item(key = "family") {
                                EmptyState("This folder couldn’t be opened", familyProblem.words, modifier = Modifier.padding(top = 96.dp)) {
                                    Button(onClick = { model.families.reopen(folderId!!) }) { Text("Try again") }
                                }
                            }
                            words.isNotEmpty() && items.isEmpty() -> item(key = "none") {
                                EmptyState("No results for “${query.trim()}”", "Check the spelling, or try fewer words.", modifier = Modifier.padding(top = 48.dp))
                            }
                            folderId != null && folderId in state.failedFolders && !loaded -> item(key = "failed") {
                                EmptyState("This folder couldn’t be opened", "The connection dropped while it was loading. Nothing in it has changed.", modifier = Modifier.padding(top = 96.dp)) {
                                    Button(onClick = { model.refresh(folderId) }) { Text("Try again") }
                                }
                            }
                            !loaded && state.unreachable && (folderId == null || folderId !in state.loading) -> item(key = "offline") {
                                // Nothing on this phone for this folder and no network to fetch it: say so instead of a blank list.
                                EmptyState("Not opened on this phone yet", "“$folderName” hasn’t been opened here before, so there’s nothing to show offline. It opens when you’re back online.", modifier = Modifier.padding(top = 96.dp))
                            }
                            !loaded -> item(key = "loading") { if (grid) SkeletonTiles(columns) else SkeletonRows() }
                            items.isEmpty() && tagFilter != null -> item(key = "untagged") {
                                val name = tagList.tags.firstOrNull { it.id == tagFilter }?.name ?: ""
                                EmptyState("Nothing tagged $name", "Nothing in this folder carries this tag.", modifier = Modifier.padding(top = 64.dp))
                            }
                            items.isEmpty() && ((unread.isEmpty() && pending.isEmpty()) || words.isNotEmpty()) -> item(key = "empty") {
                                if (family || !can.add) EmptyState("Nothing here yet", modifier = Modifier.padding(top = 64.dp, bottom = 32.dp))
                                else EmptyState("Nothing here yet", "Use + to add files, or save to HushOS from the Files app.", modifier = Modifier.padding(top = 64.dp, bottom = 32.dp))
                            }
                        }
                        fun open(item: Opened) {
                            if (item.isFolder) { query = ""; stack.add(item) }
                            // An image or a PDF pages through the list as it shows: its sort, its filter, its search.
                            else if (!model.showArchive(item) && !model.showViewer(item, items)) scope.launch { model.downloadOpened(item)?.let { (uri, opened) -> openWith(context, uri, mimeOf(opened), model, opened.name, opened.id, opened.node.workspaceId) } }
                        }
                        // While this selection's batch runs, taps that would change it are ignored.
                        fun toggle(item: Opened) { if (!trashing) picked = if (item.id in picked) picked - item.id else picked + item.id }
                        // Offline, a file that isn't on this phone can't open: it dims and says so.
                        fun away(item: Opened) = state.unreachable && !item.isFolder && state.offline.none(model.keepKey(item)::names)
                        if (grid) items(items.chunked(columns), key = { "tiles:" + it.first().id }) { line ->
                            TileRow(columns, line.size) { slot ->
                                val item = line[slot]
                                NodeTile(model, state, item,
                                    onClick = { if (selecting) toggle(item) else open(item) },
                                    // There is no room for ⋮: a long press opens the item sheet, as in Photos; while selecting it toggles, as a row's does.
                                    onLongClick = { if (selecting) toggle(item) else { sheetSelects = true; sheetFor = item to ItemSheet.MENU } },
                                    onActions = if (selecting) null else ({ sheetSelects = true; sheetFor = item to ItemSheet.MENU }),
                                    selecting = selecting, selected = item.id in picked, away = away(item))
                            }
                        } else items(items, key = { it.id }) { item ->
                            NodeRow(model, state, item,
                                note = if (words.isEmpty()) null else "In " + (item.node.parentId?.let { if (it == state.rootId) "Files" else model.itemIn(item.node.workspaceId, it)?.name } ?: "Files"),
                                onClick = { if (selecting) toggle(item) else open(item) },
                                // Long-press starts selecting, as Material lists do; ⋮ opens the item sheet.
                                onLongClick = { if (!can.selects) { sheetSelects = false; sheetFor = item to ItemSheet.MENU } else if (!selecting) { selecting = true; picked = setOf(item.id) } else toggle(item) },
                                onMore = { sheetSelects = false; sheetFor = item to ItemSheet.MENU },
                                selecting = selecting, selected = item.id in picked,
                                away = away(item))
                        }
                        // Where this person may write in the folder on screen, as for any row of it; not while selecting.
                        fun moreFor(node: com.hushos.app.data.drive.NodeView): (() -> Unit)? = if (can.change && !selecting && node.id !in state.trashing) ({ unreadFor = node }) else null
                        // A search and a tag go by names and records these don't have here.
                        if (loaded && words.isEmpty() && tagFilter == null) {
                            if (grid) items(pending.chunked(columns), key = { "pending:" + it.first().key }) { line -> TileRow(columns, line.size) { slot -> PendingTile(line[slot]) } }
                            else items(pending, key = { "pending:" + it.key }) { PendingNodeRow(it) }
                        }
                        if (words.isEmpty() && tagFilter == null) {
                            if (grid) items(unread.chunked(columns), key = { "unread:" + it.first().id }) { line -> TileRow(columns, line.size) { slot -> UnreadableTile(line[slot], moreFor(line[slot])) } }
                            else items(unread, key = { "unread:" + it.id }) { UnreadableRow(it, moreFor(it)) }
                        }
                    }
                }
            }
            if (showPaste && pasteText != null) {
                PasteBar(pasteText, pasteProblem, onPaste = { model.paste(folderId) }, onClear = { model.clearClipboard() }, modifier = Modifier.align(Alignment.BottomCenter))
            }
        }
    }
    movingMany?.let { asked -> MovePicker(model, state, asked) { movingMany = null; clearSelection() } }
    sharing?.let { item -> ShareSheet(model, state, item) { sharing = null; clearSelection(); model.refreshAccess() } }
    sendingMany?.let { items -> SendCopy(model, state, items) { sendingMany = null } }
    convertingMany?.let { items ->
        ConvertSheet(formatOrSize = { convertingMany = null; convertMany = items }, onePdf = { convertingMany = null; pdfMany = items },
            dismiss = { convertingMany = null })
    }
    convertMany?.let { items -> ConvertImagesSheet(model, items) { convertMany = null } }
    pdfMany?.let { items -> ImagesPdfSheet(model, state, items) { pdfMany = null } }
    pagesMany?.let { items -> PdfPagesSheet(model, state, items) { pagesMany = null } }
    compressingMany?.let { items -> com.hushos.app.ui.viewers.CompressSheet(model, state, items) { compressingMany = null } }
    taggingMany?.let { items -> ItemTagsSheet(model, state, items) { taggingMany = null } }
    colouringMany?.let { items -> FolderColourDialog(items, onPick = { model.recolour(items, it); colouringMany = null }, onDismiss = { colouringMany = null }) }
    unreadFor?.let { node -> UnreadableActions(model, node) { unreadFor = null } }
    sheetFor?.let { (item, open) ->
        ItemActions(model, state, item, open = open, onSelect = if (sheetSelects) ({ selecting = true; picked = setOf(item.id) }) else null) { sheetFor = null; model.refreshAccess() }
    }
}

/* Whether `item` sits somewhere below `folder`. */
private fun isBelow(model: DriveViewModel, item: Opened, folder: String): Boolean {
    var cursor = item.node.parentId
    var steps = 0
    while (cursor != null && steps++ < 256) {
        if (cursor == folder) return true
        cursor = model.itemIn(item.node.workspaceId, cursor)?.node?.parentId
    }
    return false
}

/* The sort button's menu: View (list or grid), then Sort by with a check and the direction in words, then Show only with this folder's tags. */
@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun SortMenu(expanded: Boolean, dismiss: () -> Unit, view: String, sortKey: String, ascending: Boolean, tags: List<com.hushos.app.data.drive.Tag>, tagFilter: String?, onView: (String) -> Unit, onSort: (String) -> Unit, onTag: (String) -> Unit) {
    val alpine = Alpine.colors
    DropdownMenu(expanded = expanded, onDismissRequest = dismiss, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu, modifier = Modifier.width(264.dp)) {
        Text("View", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
        for ((key, label) in listOf("list" to "List", "grid" to "Grid")) {
            val on = key == view
            DropdownMenuItem(
                text = { Text(label, style = MaterialTheme.typography.bodyLarge, fontWeight = if (on) FontWeight.Medium else null) },
                trailingIcon = if (on) ({ Icon(Icons.Outlined.Check, null, tint = alpine.onTint) }) else null,
                onClick = { onView(key) },
                modifier = if (on) Modifier.background(alpine.tint) else Modifier,
            )
        }
        HorizontalDivider(Modifier.padding(vertical = AlpineSpace.S2), color = alpine.divider)
        Text("Sort by", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
        for (key in listOf("name", "modified", "size", "kind")) {
            val on = key == sortKey
            DropdownMenuItem(
                text = { Text(sortLabel(key), style = MaterialTheme.typography.bodyLarge, fontWeight = if (on) FontWeight.Medium else null) },
                trailingIcon = if (on) ({
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(direction(key, ascending), style = MaterialTheme.typography.bodySmall, color = alpine.onTint, modifier = Modifier.padding(end = AlpineSpace.S2))
                        Icon(Icons.Outlined.Check, null, tint = alpine.onTint)
                    }
                }) else null,
                // Tapping the order in force reverses it.
                onClick = { onSort(key) },
                modifier = if (on) Modifier.background(alpine.tint) else Modifier,
            )
        }
        HorizontalDivider(Modifier.padding(vertical = AlpineSpace.S2), color = alpine.divider)
        Text("Show only", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
        if (tags.isEmpty()) Text("No tags in this folder", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
        else FlowRow(Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
            for (tag in tags) AlpineChip(tag.name, selected = tag.id == tagFilter, onClick = { onTag(tag.id) }, leading = { TagDot(tag.colour) })
        }
    }
}

/* An icon button that says what it does on a long press, as the selection bar's tooltips. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Labelled(label: String, content: @Composable () -> Unit) {
    androidx.compose.material3.TooltipBox(
        positionProvider = androidx.compose.material3.TooltipDefaults.rememberTooltipPositionProvider(androidx.compose.material3.TooltipAnchorPosition.Below),
        tooltip = {
            val alpine = Alpine.colors
            Text(label, color = alpine.onSnackbar, style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.background(alpine.snackbar, RoundedCornerShape(4.dp)).padding(horizontal = 8.dp, vertical = 4.dp))
        },
        state = androidx.compose.material3.rememberTooltipState(),
    ) { content() }
}
