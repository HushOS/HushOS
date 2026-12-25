package com.hushos.app.ui.drive

import androidx.compose.runtime.retain.retain
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.RemoveCircleOutline
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.drive.ItemKind
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.AlpineChip
import com.hushos.app.ui.Button
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.UnloadedState
import com.hushos.app.ui.LocalFootBars
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.RestoredFolder
import com.hushos.app.ui.SearchPill
import com.hushos.app.ui.SkeletonRows
import com.hushos.app.ui.TagDot
import com.hushos.app.ui.account.ApprovalBanner
import com.hushos.app.ui.account.SettingsScreen
import com.hushos.app.ui.openWith
import com.hushos.app.ui.rememberSavedItem
import com.hushos.app.ui.sharing.PersonAvatar
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

/* What search's type chips narrow it to: everything, or one kind (`ItemKind`, the web's split). */
enum class TypeFilter(val label: String, val kind: ItemKind?) {
    ALL("All", null), FOLDERS("Folders", ItemKind.FOLDER), IMAGES("Images", ItemKind.IMAGE), VIDEOS("Videos", ItemKind.VIDEO), DOCUMENTS("Documents", ItemKind.DOCUMENT);

    fun matches(item: Opened): Boolean = kind == null || ItemKind.of(item) == kind
}

/*
 * Where a search hit or a row of Home says it is: for a family folder's item, its family, the family folder and each
 * folder below it down to its own (`family`, top down); otherwise its own folder's name, "Files" for the top. Null for a
 * folder whose name isn't known here yet, never "Files" for it.
 */
fun placeLine(parentId: String?, rootId: String?, family: List<String>?, nameOf: (String) -> String?): String? =
    family?.joinToString(" › ") ?: if (parentId == null || parentId == rootId) "Files" else nameOf(parentId)

/*
 * Home's page for a folder opened from Recent (`screen`, "folder:<id>"): a family folder's names its workspace too
 * ("folder:<id>:<workspace>"), so it opens as that family folder's row, as the family's own page opens its folders,
 * never as another workspace's row with the same id.
 */
fun folderScreen(item: Opened, family: Boolean): String = if (family) "folder:${item.id}:${item.node.workspaceId}" else "folder:${item.id}"

/* The folder and, for a family folder, its workspace, from Home's page; null when the page is no folder's. */
fun folderOfScreen(screen: String): Pair<String, String?>? {
    if (!screen.startsWith("folder:")) return null
    val parts = screen.removePrefix("folder:").split(':')
    return when (parts.size) {
        1 -> parts[0] to null
        2 -> parts[0] to parts[1].ifEmpty { null }
        else -> null
    }
}

private fun searchWords(query: String) = query.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }

/*
 * What search finds among `rows` (this drive's and the family folders', alike): every row each query word lands in, by its
 * name, its tags (`tagNames`, read from the list of the place the row is in) or its kind of file ("PDF document", "PNG image"), or a kind word ("photos") naming its kind;
 * folders first, then by name, at most 200.
 */
fun searchHits(rows: List<Opened>, query: String, filter: TypeFilter, tagNames: (Opened) -> List<String>): List<Opened> {
    val words = searchWords(query)
    if (words.isEmpty()) return emptyList()
    val kinds = words.map(ItemKind::named)
    return rows.filter { item ->
        if (!filter.matches(item)) return@filter false
        val text = (listOf(item.name, kindOf(item)) + tagNames(item)).joinToString(" ").lowercase()
        val kind = if (kinds.any { it != null }) ItemKind.of(item) else null
        words.indices.all { text.contains(words[it]) || (kinds[it] != null && kinds[it] == kind) }
    }.sortedWith(com.hushos.app.data.drive.NameOrder.rows).take(200)
}

/* Search's type chips: All, Folders, Images, Videos, Documents. */
@Composable
private fun TypeChips(value: TypeFilter, onChange: (TypeFilter) -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        for (option in TypeFilter.entries) AlpineChip(option.label, selected = value == option, onClick = { onChange(option) })
    }
}

/*
 * Home: the header, the search bar under it; then what is on this phone (once something is), and
 * Recent with the tags under its title (once there is one). Search finds things
 * by kind ("photos"). The + adds into Files, as Files' own does.
 * `screen` is which page of Home is showing: "home", "search", "phone", "tags", "settings", or
 * "folder:<id>" for a folder opened from Recent.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(model: DriveViewModel, state: DriveState, screen: String, go: (String) -> Unit) {
    when {
        screen == "search" -> { SearchScreen(model, state) { go("home") }; return }
        screen == "phone" -> { OnThisPhoneScreen(model, state) { go("home") }; return }
        // Where Photos has Settings' tab.
        screen == "settings" -> { SettingsScreen(model, state) { go("home") }; return }
        screen == "tags" -> { TagsScreen(model, state) { go("home") }; return }
        screen.startsWith("folder:") -> {
            val (id, workspace) = folderOfScreen(screen) ?: run { LaunchedEffect(screen) { go("home") }; return }
            if (workspace != null) {
                // A family folder: its own workspace's row only, as the family opened it; gone (a removal, a restart) back to Home.
                val folder = model.itemIn(workspace, id)
                if (folder == null) LaunchedEffect(screen) { go("home") } else BrowseScreen(model, state, start = folder, onLeave = { go("home") })
            } else RestoredFolder(model, id, onGone = { go("home") }) { folder -> BrowseScreen(model, state, start = folder, onLeave = { go("home") }) }
            return
        }
    }
    val alpine = Alpine.colors
    // The tag Home shows: "<workspace>|<tag id>", the workspace empty for My files (a family folder's list is its own).
    var tagFilter by rememberSaveable { mutableStateOf<String?>(null) }
    var selected by rememberSavedItem(model)
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // Adding from Home goes into Files, with Files' menu, questions and dialogs.
    val add = addInto(model, state, state.rootId, "Files")
    var fabOpen by rememberSaveable { mutableStateOf(false) }
    // New folder and the same-name questions look at what is in Files: fetched once the menu opens, if not yet.
    val rootMissing = needsLoad(state.rootId, state.folders, state.loading, state.failedFolders)
    LaunchedEffect(fabOpen, rootMissing) { if (fabOpen && rootMissing) state.rootId?.let { model.refresh(it) } }
    val clip = state.clipboard
    val paste = clip?.first?.let { items ->
        state.rootId?.takeIf { model.pasteProblem(it) == null }?.let { root -> (if (items.size == 1) "Paste “${items[0].name}”" else "Paste ${items.size} items") to { model.paste(root); Unit } }
    }
    LaunchedEffect(Unit) { model.refreshRecents(); model.refreshTags(); model.refreshOffline(); model.refreshAccess() }
    // Back online after an offline start: who can open each row comes back without a relaunch.
    LaunchedEffect(state.unreachable) { if (!state.unreachable) model.refreshAccess() }
    // A tag that went away (deleted here or elsewhere) stops filtering.
    val tagPlaces = model.families.tagPlaces()
    val filterPlace = tagFilter?.substringBefore('|')?.takeIf { it.isNotEmpty() }
    val filterTag = tagFilter?.substringAfter('|')?.let { id -> (if (filterPlace == null) state.tags else state.tagsIn(filterPlace))?.tags?.firstOrNull { it.id == id } }
    // A tag that went away (deleted here or elsewhere, once its list has been read) or whose family folder is gone (a
    // removal, a fork) stops filtering, and the files it found go with it.
    val placeIds = tagPlaces.map { it.workspaceId.lowercase() }.toSet()
    LaunchedEffect(state.tags, state.familyTags, placeIds) {
        val place = filterPlace?.lowercase()
        if (tagFilter != null && filterTag == null && (place == null || place !in placeIds || state.familyTags[place] is FamilyTags.Ready)) {
            tagFilter = null
        }
    }
    val carrying = filterTag?.let { tag -> (if (filterPlace == null) state.tags else state.tagsIn(filterPlace))?.nodesWith(tag.id)?.toSet() }
    val tagged = rememberTagged(tagFilter, carrying, state.latest.takeIf { filterPlace == null }) { filterTag?.let { if (filterPlace == null) model.tagged(it.id) else model.taggedIn(filterPlace, it.id) }.orEmpty() }
    // Only a tag whose list is here shows its files: never ones found for a family folder that has since gone.
    val rows = if (filterTag != null) tagged.orEmpty() else state.recents
    // Recent's rows on screen: the drive's first rows, if Home is where it opened (OpenMarks).
    LaunchedEffect(rows.isNotEmpty()) { if (rows.isNotEmpty()) OpenMarks.firstRows("Recent") }
    val loading = "recents" in state.loading
    val looking = filterTag != null && tagged == null
    // The tags row stays away until there is a tag to show.
    val placesWithTags = tagPlaces.filter { state.tagsIn(it.workspaceId)?.tags?.isNotEmpty() == true }
    val firstRun = !loading && state.recentsRead == true && model.searchesEverything() && state.nothingYet(model.searchable(), tagged = placesWithTags.isNotEmpty())
    val heading = filterTag?.name ?: "Recent"
    Scaffold(
        contentWindowInsets = WindowInsets(0),
        containerColor = alpine.ground,
        floatingActionButton = { if (state.rootId != null) AddButton(fabOpen, { fabOpen = it }, add, paste) },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            DestinationBar("Home") {
                if (model.photos.on) IconButton(onClick = { go("settings") }, modifier = Modifier.semantics { contentDescription = "Settings" }) {
                    Box(Modifier.clearAndSetSemantics {}) { PersonAvatar(state.user?.let { it.name.ifEmpty { it.email } }.orEmpty(), state.user?.id.orEmpty()) }
                }
            }
            Box(Modifier.padding(bottom = AlpineSpace.S2)) {
                SearchPill("Search your files", onClick = { go("search") })
            }
            // Above the list, not in it: an item added over the first row would land out of view.
            if (state.unreachable) OfflineCapsule()
            // Another device is asking this one to confirm it's you: said first, with the way to answer.
            ApprovalBanner(model.approvals)
            com.hushos.app.ui.sharing.ArrivalsLine(model, state, folderId = null)
            PullToRefreshBox(isRefreshing = loading && state.recents.isNotEmpty(), onRefresh = { model.refreshRecents(pulled = true); model.refreshAccess() }, modifier = Modifier.weight(1f)) {
                LazyColumn(Modifier.fillMaxSize(), contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 88.dp + LocalFootBars.current)) {
                    if (firstRun) {
                        item(key = "first") {
                            EmptyState("Nothing here yet", modifier = Modifier.padding(top = 40.dp)) {
                                Button(onClick = add.pickFiles, modifier = Modifier.fillMaxWidth()) {
                                    Icon(Icons.Outlined.UploadFile, null, modifier = Modifier.padding(end = AlpineSpace.S2)); Text("Upload files")
                                }
                            }
                        }
                        return@LazyColumn
                    }
                    // Recent is the page's section, at the Title size; its tags sit under it.
                    item(key = "heading") {
                        // In the heading's item: as one of its own, the first time something is kept it would land above the list's first row, out of view.
                        if (state.offline.isNotEmpty() || state.keptFolders.isNotEmpty() || state.unopened.unnamed.isNotEmpty()) OnThisPhoneRow(state) { go("phone") }
                        Text(heading, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, color = alpine.ink, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.fillMaxWidth().semantics { heading() }.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, top = AlpineSpace.S3))
                    }
                    if (state.tags.tags.isNotEmpty() || placesWithTags.isNotEmpty()) item(key = "tags") {
                        // One row that scrolls to the screen's edges, Manage its last chip.
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).heightIn(min = 48.dp).padding(horizontal = AlpineSpace.S4),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2),
                        ) {
                            // My files' tags, then each family folder's under its place's name: two lists, never merged.
                            val chip = @Composable { place: String?, tag: com.hushos.app.data.drive.Tag ->
                                val value = "${place.orEmpty()}|${tag.id}"
                                AlpineChip(tag.name, selected = tagFilter == value, leading = { TagDot(tag.colour) }, onClick = { tagFilter = if (tagFilter == value) null else value })
                            }
                            for (tag in state.tags.tags) chip(null, tag)
                            for (place in placesWithTags) {
                                Text(place.name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, modifier = Modifier.padding(start = AlpineSpace.S2, end = AlpineSpace.S1))
                                for (tag in state.tagsIn(place.workspaceId)?.tags.orEmpty()) chip(place.workspaceId, tag)
                            }
                            ManageChip { go("tags") }
                        }
                    }
                    if ((loading || looking) && rows.isEmpty()) item(key = "loading") { SkeletonRows(4) }
                    // The empty word sits in the list under its heading, never over the rows above it.
                    if (rows.isEmpty() && !loading && !looking) item(key = "empty") {
                        val name = filterTag?.name
                        // Nothing is called empty that wasn't read, as when the server refuses the drive.
                        if (name != null && (state.recentsRead == true || carrying.isNullOrEmpty())) EmptyState("Nothing tagged $name", modifier = Modifier.padding(top = AlpineSpace.S6))
                        else if (state.recentsRead == true) EmptyState("No recent files yet", modifier = Modifier.padding(top = AlpineSpace.S6))
                        else if (state.recentsRead == false) UnloadedState(Modifier.padding(top = AlpineSpace.S6), again = model::loadAgain)
                    }
                    items(rows, key = { it.id }) { item ->
                        // Offline, a file that isn't on this phone can't open: it dims and says so.
                        val away = state.unreachable && !item.isFolder && state.offline.none(model.keepKey(item)::names)
                        NodeRow(model, state, item, away = away, recent = true,
                            onClick = { if (item.isFolder) go(folderScreen(item, model.families.isFamilyItem(item))) else if (!model.showArchive(item) && !model.showViewer(item, rows)) scope.launch { model.open(context, item) } },
                            onLongClick = { selected = item }, onMore = { selected = item })
                    }
                }
            }
        }
    }
    selected?.let { item -> ItemActions(model, state, item) { selected = null; model.refreshAccess() } }
}

/*
 * A brand-new account: nothing anywhere yet, so Home offers the way to start instead of an empty Recent. `items` is what is
 * known here; a drive's own top folder is among them, and is not something the person has. Someone whose own drive is empty
 * may still have files kept from a share or a family folder, or tags (`tagged`: a family's): Home then shows as ever, since
 * On this phone and Manage are nowhere else. iOS's `HomeView.firstRun` leaves out the same.
 */
internal fun DriveState.nothingYet(items: Collection<Opened>, tagged: Boolean): Boolean =
    recents.isEmpty() && offline.isEmpty() && keptFolders.isEmpty() && unopened.unnamed.isEmpty() && tags.tags.isEmpty() && !tagged && items.none { it.node.parentId != null }

/* Whether a kept file goes from this phone by itself. One that came with a kept folder goes only with that folder, so its row never offers to, unless it can't be opened here. */
internal fun DriveState.removedAlone(entry: Offline.Entry): Boolean = unopened.isNewer(entry) != null || keptFolders.none { it.key.brought(entry) }

/*
 * The items the chosen tag names (`tag`; `carrying`: the ids its list gives it, null before that list is here): looked for
 * whenever it is the one chosen, however it came to be (a fold, coming back to Home), and again when what carries it changes
 * or the drive does (`changes`: a file replaced meanwhile is a newer one).
 * What lost the tag leaves at once. Null until the first look answers. A look ends with its tag.
 */
@Composable
internal fun rememberTagged(tag: String?, carrying: Set<String>?, changes: Any?, find: suspend () -> List<Opened>): List<Opened>? {
    var found by remember(tag) { mutableStateOf<List<Opened>?>(null) }
    LaunchedEffect(tag, carrying, changes) { if (carrying != null) found = find() }
    return found?.filter { carrying?.contains(it.id) == true }
}

/* The tags row's last chip: the manager, in the action colour, so it never reads as a tag. */
@Composable
private fun ManageChip(onClick: () -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(8.dp)
    Box(
        Modifier.heightIn(min = 32.dp).clip(shape).border(1.dp, alpine.field, shape)
            .clickable(onClickLabel = "Manage tags", role = Role.Button, onClick = onClick).padding(horizontal = AlpineSpace.S3),
        contentAlignment = Alignment.Center,
    ) { Text("Manage", style = MaterialTheme.typography.labelLarge, color = alpine.primary, maxLines = 1) }
}

private fun files(count: Int) = if (count == 1) "1 file" else "$count files"

private fun folders(count: Int) = if (count == 1) "1 folder" else "$count folders"

/* The way into the files kept on this phone, once there are any: how many. What they add up to is on its page (`keptTotal`). */
@Composable
private fun OnThisPhoneRow(state: DriveState, onClick: () -> Unit) {
    val alpine = Alpine.colors
    val kept = state.offline.size + state.unopened.unnamedCount
    val count = if (kept == 0) folders(state.keptFolders.size) else files(kept)
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = onClick, role = Role.Button).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp).background(alpine.tint, CircleShape), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Smartphone, null, tint = alpine.onTint, modifier = Modifier.size(20.dp)) }
        Text("On this phone", style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.weight(1f).padding(horizontal = AlpineSpace.S4))
        Text(count, style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
    }
}

/* "1 folder · 3 files · 1.2 GB", everything kept here, the size left out when that of one isn't known rather than understated. */
private fun keptTotal(state: DriveState): String {
    val sizes = state.offline.mapNotNull { it.size }
    val kept = state.offline.size + state.unopened.unnamedCount
    return listOfNotNull(state.keptFolders.size.takeIf { it > 0 }?.let(::folders), files(kept).takeIf { kept > 0 },
        if (sizes.size == kept && sizes.isNotEmpty()) formatBytes(sizes.sum()) else null).joinToString(" · ")
}

/*
 * Search, opened from the bar: back, the field, the type chips, then recent
 * searches until you type. Results say where each thing is. It looks through
 * the whole drive once the catalogue is built, and says less when it is not. A
 * word that names a kind ("photos", "videos", "documents", "folders") finds
 * everything of that kind, as the web's search does (`ItemKind`).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SearchScreen(model: DriveViewModel, state: DriveState, onBack: () -> Unit) {
    val alpine = Alpine.colors
    var query by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf(TypeFilter.ALL) }
    var selected by rememberSavedItem(model)
    var folder by retain { mutableStateOf<Opened?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    BackHandler(onBack = onBack)
    folder?.let { open ->
        BrowseScreen(model, state, start = open, onLeave = { folder = null })
        return
    }
    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    val words = searchWords(query)
    val hits = if (words.isEmpty()) emptyList() else searchHits(model.searchable(), query, filter) { item -> state.tagsOf(item).map { it.name } }
    // A family folder's hits carry its family's marks, as in the family folder itself.
    LaunchedEffect(hits.map { it.id to it.node.changeSeq }) { model.families.showing(hits); model.families.judge(hits) }
    DisposableEffect(Unit) { onDispose { model.families.showing(emptyList()) } }
    Column(Modifier.fillMaxSize().background(alpine.surface).statusBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(72.dp).padding(horizontal = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back") }
            TextField(
                value = query, onValueChange = { query = it }, singleLine = true,
                placeholder = { Text("Search your files") },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { model.rememberSearch(query) }),
                colors = TextFieldDefaults.colors(
                    focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
                    focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
                    unfocusedPlaceholderColor = alpine.inkMuted, focusedPlaceholderColor = alpine.inkMuted,
                ),
                modifier = Modifier.weight(1f).focusRequester(focus),
            )
            if (query.isNotEmpty()) IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Close, "Clear search") }
        }
        HorizontalDivider(color = alpine.divider)
        LazyColumn(Modifier.fillMaxSize()) {
            item(key = "types") { TypeChips(filter) { filter = it } }
            if (words.isEmpty()) items(state.recentSearches, key = { "recent:$it" }) { term ->
                Row(Modifier.fillMaxWidth().height(56.dp).clickable { query = term }.padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Outlined.History, null, tint = alpine.inkMuted)
                    Text(term, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = AlpineSpace.S4))
                }
            }
            if (words.isNotEmpty() && hits.isEmpty()) item(key = "none") {
                // Nothing was searched, so nothing is said to be missing.
                if (state.unloaded) UnloadedState(Modifier.padding(top = 64.dp), again = model::loadAgain)
                else EmptyState(
                    "No results for “${query.trim()}”",
                    if (model.searchesEverything()) null else "Only folders you’ve opened on this phone were searched.",
                    modifier = Modifier.padding(top = 64.dp),
                ) { if (filter != TypeFilter.ALL) TextButton(onClick = { filter = TypeFilter.ALL }) { Text("Search all types") } }
            }
            items(hits, key = { it.id }) { item ->
                NodeRow(model, state, item, note = model.placeOf(item)?.let { "In $it" },
                    onClick = {
                        model.rememberSearch(query)
                        if (item.isFolder) folder = item else if (!model.showArchive(item) && !model.showViewer(item, hits)) scope.launch { model.open(context, item) }
                    },
                    onLongClick = { selected = item }, onMore = { selected = item })
            }
        }
    }
    selected?.let { item -> ItemActions(model, state, item) { selected = null } }
}

/* The files kept on this phone, newest first: they open without a connection. Long-press asks before removing one. */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun OnThisPhoneScreen(model: DriveViewModel, state: DriveState, onBack: () -> Unit) {
    val alpine = Alpine.colors
    var selected by rememberSavedItem(model)
    var removing by retain { mutableStateOf<Offline.Entry?>(null) }
    var removingFolder by retain { mutableStateOf<Offline.Folder?>(null) }
    var removingUnnamed by retain { mutableStateOf<Offline.Unopened.Unnamed?>(null) }
    var browsing by retain { mutableStateOf<Opened?>(null) }
    // A kept folder this session can't open in the tree (a family's or a share's without a connection): its files, as kept.
    var holding by rememberSaveable { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    BackHandler(onBack = onBack)
    LaunchedEffect(Unit) { model.refreshOffline() }
    // A kept folder opens as a folder: what is in it opens without a connection.
    browsing?.let { folder ->
        BrowseScreen(model, state, start = folder, onLeave = { browsing = null })
        return
    }
    val held = holding?.let { id -> state.keptFolders.firstOrNull { it.key.text == id } }
    BackHandler(enabled = held != null) { holding = null }
    // Files that came with a kept folder are listed under it, not one by one, but for one that can't be opened here.
    val looseFiles = if (held != null) state.offline.filter(held.key::brought).sortedWith(compareBy(com.hushos.app.data.drive.NameOrder.names) { it.name }) else state.offline.filter { it.via == null || state.unopened.isNewer(it) != null }
    // By its workspace when its record has one: never another place's row by the same id.
    fun rowOf(key: Offline.Key): Opened? = (if (key.workspaceId != null) model.itemIn(key.workspaceId, key.id) else model.item(key.id))?.takeIf { model.keepKey(it).groupId == key.groupId }
    // Its row when the file was replaced since it was kept: that opens as any other row does.
    fun replaced(entry: Offline.Entry): Opened? = rowOf(entry.key)?.takeIf { row -> row.node.currentVersion?.id.let { it != null && it != entry.versionId } }
    // Nothing but what is here opens while the app waits for an update (UpdateScreen): a folder as its kept files, a file as kept,
    // and one known to be older says so.
    val onlyHere = model.updateOwed
    val open = { entry: Offline.Entry ->
        val now = replaced(entry)
        // A kept zip opens as its list, from the kept copy, never in another app; an image or a PDF in the viewer, paging
        // through the loose kept files from their copies.
        if (now != null) { if (onlyHere) model.openKeptOlder(entry, now) else model.openReplaced(now) }
        else model.openKept(entry, looseFiles.filter { replaced(it) == null })
    }
    Column(Modifier.fillMaxSize()) {
        DestinationBar(held?.name ?: "On this phone", onBack = { if (held != null) holding = null else onBack() }) {
            held?.let { RemoveKept(it.name) { removingFolder = it } }
        }
        if (state.unreachable) OfflineCapsule()
        if (state.offline.isEmpty() && state.keptFolders.isEmpty() && state.unopened.unnamed.isEmpty()) {
            if (state.offlineRead) EmptyState("Nothing on this phone yet", "Choose Keep on this phone in a file’s menu.", modifier = Modifier.padding(top = 120.dp))
            return@Column
        }
        LazyColumn(Modifier.fillMaxSize()) {
            if (held == null) item(key = "about") {
                Text(keptTotal(state),
                    style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, bottom = AlpineSpace.S2))
            }
            if (held == null) items(state.keptFolders, key = { "folder-" + it.key.text }) { kept ->
                val files = state.offline.filter(kept.key::brought)
                // The failure count is added by the row itself, in red.
                val note = listOfNotNull(if (files.size == 1) "1 file" else "${files.size} files", files.mapNotNull { it.size }.takeIf { it.isNotEmpty() }?.let { formatBytes(it.sum()) }).joinToString(" · ")
                val folder = if (onlyHere) null else rowOf(kept.key)
                if (folder != null) NodeRow(model, state, folder, note = note, onClick = { browsing = folder }, onLongClick = { removingFolder = kept }, onMore = { selected = folder })
                else Row(
                    // A kept folder this session cannot open in the tree yet: its name and what it holds; its files open as kept.
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).combinedClickable(onClick = { holding = kept.key.text }, onLongClick = { removingFolder = kept }).padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Folder, null, tint = alpine.inkMuted) }
                    Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                        Text(kept.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(note, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                    RemoveKept(kept.name) { removingFolder = kept }
                }
            }
            if (held == null) items(state.unopened.unnamed, key = { "unopened-" + it.newer }) { unnamed ->
                val remove = { removingUnnamed = unnamed }
                // No list names them and they don't open: how many is all the phone knows, and Remove all it can do.
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = AlpineSpace.S4, end = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Smartphone, null, tint = alpine.inkMuted) }
                    Column(Modifier.weight(1f).padding(start = AlpineSpace.S4).semantics(mergeDescendants = true) {}) {
                        Text(files(unnamed.count), style = MaterialTheme.typography.bodyLarge, maxLines = 1)
                        Text(shut(unnamed.newer), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                    RemoveKept(files(unnamed.count), remove)
                }
            }
            items(looseFiles, key = { it.key.text }) { entry ->
                val item = rowOf(entry.key).takeUnless { onlyHere && replaced(entry) != null }
                // In the size's place: what matters of a file that doesn't open.
                val size = state.unopened.isNewer(entry)?.let(::shut) ?: entry.size?.let { formatBytes(it) } ?: item?.size?.let { formatBytes(it) }
                val remove = { removing = entry }.takeIf { state.removedAlone(entry) }
                if (item != null) NodeRow(model, state, item, note = size ?: "", onClick = { open(entry) }, onLongClick = remove ?: { selected = item }, onMore = { selected = item })
                else Row(
                    // A kept file this session cannot name in the tree yet: its name and size, nothing more.
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).combinedClickable(onClick = { open(entry) }, onLongClick = remove).padding(start = AlpineSpace.S4, end = if (remove != null) AlpineSpace.S1 else AlpineSpace.S4),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Smartphone, null, tint = alpine.inkMuted) }
                    Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                        Text(entry.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        size?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
                    }
                    remove?.let { RemoveKept(entry.name, it) }
                }
            }
        }
    }
    selected?.let { item -> ItemActions(model, state, item) { selected = null } }
    removingFolder?.let { kept ->
        AlertDialog(
            onDismissRequest = { removingFolder = null },
            title = { Text("Remove from this phone?") },
            text = { Text("“${kept.name}” and everything in it stay in HushOS.") },
            confirmButton = { TextButton(onClick = { model.forgetKeptFolder(kept); removingFolder = null }) { Text("Remove") } },
            dismissButton = { TextButton(onClick = { removingFolder = null }) { Text("Cancel") } },
        )
    }
    removingUnnamed?.let { unnamed ->
        AlertDialog(
            onDismissRequest = { removingUnnamed = null },
            title = { Text("Remove from this phone?") },
            // Nothing says what they were, so not that they stay in HushOS.
            text = { Text(if (unnamed.count == 1) "1 file that can’t be opened here." else "${unnamed.count} files that can’t be opened here.") },
            confirmButton = { TextButton(onClick = { model.forgetUnopened(unnamed); removingUnnamed = null }) { Text("Remove") } },
            dismissButton = { TextButton(onClick = { removingUnnamed = null }) { Text("Cancel") } },
        )
    }
    removing?.let { entry ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text("Remove from this phone?") },
            text = { Text("“${entry.name}” stays in HushOS.") },
            confirmButton = { TextButton(onClick = { model.forgetOffline(entry); removing = null }) { Text("Remove") } },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("Cancel") } },
        )
    }
}

private fun shut(newer: Boolean) = if (newer) "Update HushOS to open this" else "Can’t be opened here"

/* A kept row with no file menu yet: letting go of it (which asks first) still shows on the row. */
@Composable
private fun RemoveKept(name: String, onClick: () -> Unit) {
    Labelled("Remove from this phone") { IconButton(onClick = onClick) { Icon(Icons.Outlined.RemoveCircleOutline, "Remove $name from this phone", tint = Alpine.colors.inkMuted) } }
}
