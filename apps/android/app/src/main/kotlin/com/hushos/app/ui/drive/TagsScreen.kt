package com.hushos.app.ui.drive

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.drive.NameOrder
import com.hushos.app.data.drive.Tag
import com.hushos.app.data.drive.TagRegistry
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.ColourDialog
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.LocalFootBars
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.SkeletonRows
import com.hushos.app.ui.TagDot
import com.hushos.app.ui.openWith
import com.hushos.app.ui.rememberSavedItem
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

/* A place with a tag list: My files (no `workspace`), or a family folder ("<family> › <folder>"). */
private data class TagsPlace(val workspace: String?, val name: String, val writable: Boolean)

/* A tag in its place's list: the same name in two places is two tags. */
private data class PlacedTag(val place: TagsPlace, val tag: Tag, val count: Int) {
    val key get() = "${place.workspace.orEmpty()}|${tag.id}"
}

/* What is asked about one tag: its new name, its colour, or whether it goes. */
private enum class Asked { RENAME, COLOUR, REMOVE }

private const val NAME_LIMIT = 40

private fun items(count: Int) = if (count == 1) "1 item" else "$count items"

/*
 * Tags: every tag this phone can open in one list, My files' and then each family folder's, each saying where it is used
 * once there is more than one place, with a filter for whose. A tap shows what a tag is on; its ⋮ renames, recolours and
 * removes it, where this phone may write. `browse` is off over an item's own sheet, where a tap would lead away from it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TagsScreen(model: DriveViewModel, state: DriveState, browse: Boolean = true, onBack: () -> Unit) {
    val alpine = Alpine.colors
    var whose by rememberSaveable { mutableStateOf(0) }
    var creating by rememberSaveable { mutableStateOf(false) }
    var opened by rememberSaveable { mutableStateOf<String?>(null) }
    BackHandler(onBack = onBack)
    LaunchedEffect(Unit) { model.refreshTags() }
    val places = listOf(TagsPlace(null, "My files", true)) + model.families.tagPlaces().map { TagsPlace(it.workspaceId, it.name, it.writable) }
    fun registryOf(place: TagsPlace): TagRegistry? = if (place.workspace == null) state.tags else state.tagsIn(place.workspace)
    fun failedIn(place: TagsPlace) = place.workspace?.let { state.familyTags[it.lowercase()] } as? FamilyTags.Unavailable
    fun placed(place: TagsPlace) = registryOf(place)?.let { list ->
        list.tags.sortedWith(compareBy(NameOrder.names) { it.name }).map { PlacedTag(place, it, list.nodesWith(it.id).size) }
    }.orEmpty()
    val several = places.size > 1
    opened?.let { key ->
        val tag = places.firstOrNull { it.workspace.orEmpty() == key.substringBefore('|') }?.let(::placed)?.firstOrNull { it.key == key }
        // Removed, here or by someone else, or its family folder gone: back to the list.
        if (tag == null) LaunchedEffect(key) { opened = null } else TagItemsScreen(model, state, tag, registryOf(tag.place)) { opened = null }
        return
    }
    val shown = places.filter { !several || whose == 0 || (whose == 1) == (it.workspace == null) }
    val tags = shown.flatMap(::placed)
    val loading = shown.any { if (it.workspace == null) state.tagsRead == null else registryOf(it) == null && failedIn(it) == null }
    // My files' own reason is in the message every page shows; a family folder's is said here.
    val failed: List<Pair<TagsPlace, String?>> = shown.mapNotNull { place ->
        if (place.workspace == null) (place to null).takeIf { state.tagsRead == false } else failedIn(place)?.let { place to it.words }
    }
    Scaffold(
        contentWindowInsets = WindowInsets(0), containerColor = alpine.ground,
        topBar = { DestinationBar("Tags", onBack = onBack) },
        floatingActionButton = { NewTagButton { creating = true } },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            if (state.unreachable) OfflineCapsule()
            if (several) SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) {
                val family = model.families.trashFamily?.name?.trim().orEmpty().ifEmpty { "Family" }
                for ((index, label) in listOf("All", "My files", family).withIndex()) SegmentedButton(
                    selected = whose == index, onClick = { whose = index }, shape = SegmentedButtonDefaults.itemShape(index, 3),
                    // No tick: in a third of the width it pushed a family's name into the edge.
                    icon = {},
                ) { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            }
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(bottom = 88.dp + LocalFootBars.current)) {
                for ((place, words) in failed) item(key = "failed:${place.workspace}") {
                    Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S1, top = AlpineSpace.S2, bottom = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(if (place.workspace == null) "Your tags couldn’t be opened" else "The tags in ${place.name} couldn’t be opened", style = MaterialTheme.typography.bodyLarge)
                            words?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
                        }
                        TextButton(onClick = { model.refreshTags() }) { Text("Try again") }
                    }
                }
                items(tags, key = { it.key }) { placed ->
                    TagRow(model, state, placed, where = placed.place.name.takeIf { several }, onOpen = if (browse) ({ opened = placed.key }) else null)
                }
                if (loading) item(key = "loading") { SkeletonRows(if (tags.isEmpty()) 4 else 2) }
                if (tags.isEmpty() && !loading && failed.isEmpty()) item(key = "none") { EmptyState("No tags yet", modifier = Modifier.padding(top = 64.dp)) }
            }
        }
    }
    if (creating) {
        val writable = places.filter { it.writable && registryOf(it) != null }
        // My files unless the family's tags are what is on screen; the sheet says which, and who sees it.
        NewTagSheet(model, writable, writable.firstOrNull { whose == 2 && it.workspace != null } ?: places.first(), ::registryOf,
            // A tag added to a place the filter hides would seem lost, so the filter goes back to All.
            adding = { place -> if (shown.none { it.workspace == place.workspace }) whose = 0 }) { creating = false }
    }
}

/* The page's one way to add: Files' round button, with its words. */
@Composable
private fun NewTagButton(onClick: () -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(16.dp)
    ExtendedFloatingActionButton(
        onClick = onClick, shape = shape, containerColor = alpine.tint, contentColor = alpine.onTint,
        elevation = if (alpine.high) FloatingActionButtonDefaults.elevation(0.dp, 0.dp, 0.dp, 0.dp) else FloatingActionButtonDefaults.elevation(),
        // The name is the icon's: the button hides its text from TalkBack.
        icon = { Icon(Icons.Outlined.Add, "New tag") }, text = { Text("New tag") },
        modifier = Modifier.padding(bottom = LocalFootBars.current).then(if (alpine.high) Modifier.border(2.dp, alpine.edge, shape) else Modifier),
    )
}

@Composable
private fun TagRow(model: DriveViewModel, state: DriveState, placed: PlacedTag, where: String?, onOpen: (() -> Unit)?) {
    val alpine = Alpine.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).then(if (onOpen != null) Modifier.clickable(role = Role.Button, onClick = onOpen) else Modifier)
            .padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { TagDot(placed.tag.colour, 14.dp) }
        Column(Modifier.weight(1f).padding(horizontal = AlpineSpace.S4, vertical = 6.dp)) {
            // Whole at the largest text sizes: cut short, two tags can read the same.
            val lines = if (LocalDensity.current.fontScale >= 1.5f) Int.MAX_VALUE else 1
            Text(placed.tag.name, style = MaterialTheme.typography.bodyLarge, maxLines = lines, overflow = TextOverflow.Ellipsis)
            where?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = lines, overflow = TextOverflow.Ellipsis) }
        }
        // Said in full to TalkBack; the bare number is enough beside the name.
        Text("${placed.count}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
            modifier = Modifier.semantics { contentDescription = items(placed.count) }.padding(end = if (placed.place.writable) 0.dp else AlpineSpace.S3))
        if (placed.place.writable) TagMenu(model, state, placed, where)
    }
}

/* A tag's ⋮ and what it asks: Rename, Colour, Remove tag. Only where this phone may write its list. `where` is its place, read aloud where tags of several are listed. */
@Composable
private fun TagMenu(model: DriveViewModel, state: DriveState, placed: PlacedTag, where: String? = null) {
    val alpine = Alpine.colors
    val (place, tag) = placed
    var menu by remember { mutableStateOf(false) }
    var asked by rememberSaveable { mutableStateOf<Asked?>(null) }
    val done = { asked = null }
    Box {
        IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "More for ${listOfNotNull(tag.name, where).joinToString()}", tint = alpine.inkMuted) }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
            DropdownMenuItem(text = { Text("Rename") }, onClick = { menu = false; asked = Asked.RENAME })
            DropdownMenuItem(text = { Text("Colour") }, onClick = { menu = false; asked = Asked.COLOUR })
            DropdownMenuItem(text = { Text("Remove tag", color = alpine.danger) }, onClick = { menu = false; asked = Asked.REMOVE })
        }
    }
    when (asked) {
        Asked.RENAME -> {
            // Names stay in memory: saved state is written outside the app.
            var draft by retain { mutableStateOf(tag.name) }
            val others = (if (place.workspace == null) state.tags else state.tagsIn(place.workspace))?.tags.orEmpty().filter { it.id != tag.id }
            val problem = nameProblem(draft, others)
            AlertDialog(
                onDismissRequest = done,
                title = { Text("Rename tag") },
                text = {
                    OutlinedTextField(value = draft, onValueChange = { draft = it }, singleLine = true, label = { Text("Name") },
                        isError = problem != null, supportingText = problem?.let { { Text(it) } })
                },
                confirmButton = { TextButton(enabled = draft.isNotBlank() && problem == null, onClick = { done(); model.editTags(place.workspace) { it.rename(tag.id, draft) } }) { Text("Rename") } },
                dismissButton = { TextButton(onClick = done) { Text("Cancel") } },
            )
        }
        Asked.COLOUR -> ColourDialog(tag.name, current = tag.colour, onPick = { colour -> done(); model.editTags(place.workspace) { it.recolour(tag.id, colour) } }, onDismiss = done)
        Asked.REMOVE -> AlertDialog(
            onDismissRequest = done,
            title = { Text("Remove “${tag.name}”?") },
            text = {
                val list = if (place.workspace == null) "your list" else "the family’s list"
                Text(if (placed.count == 0) "It leaves $list." else "It comes off ${items(placed.count)} and leaves $list.")
            },
            confirmButton = { TextButton(onClick = { done(); model.editTags(place.workspace) { it.remove(tag.id) } }) { Text("Remove tag", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = done) { Text("Cancel") } },
        )
        null -> {}
    }
}

/* Why a tag can't take this name, once something is typed: the one another tag of the same list has, or one too long. */
private fun nameProblem(typed: String, others: List<Tag>): String? {
    val name = typed.trim()
    return when {
        others.any { it.name.equals(name, ignoreCase = true) } -> "There’s already a tag called “$name”."
        name.codePointCount(0, name.length) > NAME_LIMIT -> "Use at most $NAME_LIMIT characters."
        else -> null
    }
}

/*
 * A new tag: its name, where it is for (asked once there is more than one place this phone may write), and its colour.
 * Each place keeps its own list, so what is on show says who will see it: the family sees a family folder's.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun NewTagSheet(model: DriveViewModel, places: List<TagsPlace>, first: TagsPlace, registryOf: (TagsPlace) -> TagRegistry?, adding: (TagsPlace) -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    // Names stay in memory: saved state is written outside the app.
    var name by retain { mutableStateOf("") }
    var chosen by rememberSaveable { mutableStateOf(first.workspace) }
    var colour by rememberSaveable { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf(false) }
    // The folder chosen can go meanwhile (removed, or a key change): then nothing is added until a place is chosen again.
    val place = places.firstOrNull { it.workspace == chosen }
    val list = place?.let(registryOf)
    val problem = nameProblem(name, list?.tags.orEmpty())
    val suggested = TagRegistry.OFFERED[(list?.tags?.size ?: 0) % TagRegistry.OFFERED.size]
    val ready = place != null && list != null && name.isNotBlank() && problem == null
    val add = { if (ready) { val typed = name; val picked = colour ?: suggested; dismiss(); place?.let(adding); model.editTags(chosen) { it.add(typed, picked) } } }
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
            Text("New tag", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(
                value = name, onValueChange = { name = it }, singleLine = true, label = { Text("Name") },
                isError = problem != null, supportingText = (problem ?: "Only you see it.".takeIf { places.size == 1 && place != null })?.let { { Text(it) } },
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done), keyboardActions = KeyboardActions(onDone = { add() }),
                modifier = Modifier.fillMaxWidth(),
            )
            val seenBy = if (place == null) "You can’t add tags there now. Choose another place." else if (place.workspace == null) "Only you see it." else "Everyone in the family sees it."
            if (places.size > 1 || place == null) Box {
                OutlinedTextField(
                    value = place?.name.orEmpty(), onValueChange = {}, readOnly = true, label = { Text("Used in") }, isError = place == null,
                    supportingText = { Text(seenBy) },
                    trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = picking) }, modifier = Modifier.fillMaxWidth(),
                )
                // Over the field, so a tap anywhere on it opens the list (a read-only field takes no taps of its own).
                // It covers the field for TalkBack too, so it says what the field does.
                Box(Modifier.matchParentSize().clickable(role = Role.DropdownList, onClickLabel = "Choose a place") { picking = true }
                    .semantics { contentDescription = listOfNotNull("Used in", place?.name, seenBy).joinToString(", ") })
                DropdownMenu(expanded = picking, onDismissRequest = { picking = false }, containerColor = alpine.menu, modifier = Modifier.fillMaxWidth(0.86f)) {
                    for (option in places) DropdownMenuItem(
                        text = { Text(option.name) }, trailingIcon = if (option == place) ({ Icon(Icons.Outlined.Check, null) }) else null,
                        onClick = { chosen = option.workspace; picking = false },
                    )
                }
            }
            FlowRow { for (swatch in TagRegistry.OFFERED) Swatch(swatch, selected = swatch == (colour ?: suggested)) { colour = swatch } }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2, Alignment.End), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = dismiss) { Text("Cancel") }
                Button(enabled = ready, onClick = add) { Text("Add") }
            }
        }
    }
}

/* What a tag is on, from every folder of its place: Recent's rows, and the tag's own ⋮ at the top. */
@Composable
private fun TagItemsScreen(model: DriveViewModel, state: DriveState, placed: PlacedTag, registry: TagRegistry?, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val workspace = placed.place.workspace
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var folder by retain { mutableStateOf<Opened?>(null) }
    var selected by rememberSavedItem(model)
    BackHandler(onBack = onBack)
    folder?.let { BrowseScreen(model, state, start = it, onLeave = { folder = null }); return }
    val found = rememberTagged(placed.key, registry?.nodesWith(placed.tag.id)?.toSet(), state.latest.takeIf { workspace == null }) { if (workspace == null) model.tagged(placed.tag.id) else model.taggedIn(workspace, placed.tag.id) }
    // A family folder's rows carry its family's marks, as in the family folder itself.
    LaunchedEffect(found?.map { it.id to it.node.changeSeq }) { found?.let { model.families.showing(it); model.families.judge(it) } }
    androidx.compose.runtime.DisposableEffect(Unit) { onDispose { model.families.showing(emptyList()) } }
    Scaffold(contentWindowInsets = WindowInsets(0), containerColor = alpine.ground, topBar = {
        DestinationBar(placed.tag.name, onBack = onBack, leading = { TagDot(placed.tag.colour, 14.dp) }) { if (placed.place.writable) TagMenu(model, state, placed) }
    }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            if (state.unreachable) OfflineCapsule()
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(bottom = LocalFootBars.current)) {
                if (found == null) item(key = "loading") { SkeletonRows(4) }
                else if (found.isEmpty()) item(key = "none") { EmptyState("Nothing tagged ${placed.tag.name}", modifier = Modifier.padding(top = 64.dp)) }
                items(found.orEmpty(), key = { it.id }) { item ->
                    val away = state.unreachable && !item.isFolder && state.offline.none(model.keepKey(item)::names)
                    NodeRow(model, state, item, away = away, recent = true,
                        onClick = { if (item.isFolder) folder = item else if (!model.showArchive(item) && !model.showViewer(item, found.orEmpty())) scope.launch { model.downloadOpened(item)?.let { (uri, file) -> openWith(context, uri, mimeOf(file), model, file.name, file.id, file.node.workspaceId) } } },
                        onLongClick = { selected = item }, onMore = { selected = item })
                }
            }
        }
    }
    selected?.let { item -> ItemActions(model, state, item) { selected = null; model.refreshAccess() } }
}
