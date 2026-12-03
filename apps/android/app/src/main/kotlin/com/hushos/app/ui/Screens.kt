package com.hushos.app.ui

import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.runtime.retain.retain
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.layout.heightIn
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.clickable
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.outlined.Search
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.ui.graphics.Color
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TextField
import androidx.compose.material3.FilterChip
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.DeleteForever
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DriveFileMove
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.ContentCut
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.FloatingActionButtonMenu
import androidx.compose.material3.FloatingActionButtonMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SearchBar
import androidx.compose.material3.SearchBarDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SegmentedButton
import androidx.compose.material.icons.outlined.Contacts
import androidx.compose.material.icons.outlined.DownloadForOffline
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material3.TextButton
import androidx.compose.material3.ToggleFloatingActionButton
import androidx.compose.material3.ToggleFloatingActionButtonDefaults.animateIcon
import androidx.compose.foundation.layout.offset
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material.icons.outlined.FilterList
import androidx.compose.material.icons.outlined.Check
import androidx.compose.foundation.layout.Spacer
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.material3.TopAppBar
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.material3.LinearProgressIndicator
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.EmptyTrashPlan
import com.hushos.app.ui.drive.FamilyTags
import com.hushos.app.ui.drive.ItemHeader
import com.hushos.app.ui.drive.NodeRow
import com.hushos.app.ui.drive.OFFERED_TAG_COLOURS
import com.hushos.app.ui.drive.RestoreProblem
import com.hushos.app.ui.drive.TrashPlace
import com.hushos.app.ui.drive.TrashState
import com.hushos.app.ui.drive.TrashWords
import com.hushos.app.ui.drive.mimeFor
import com.hushos.app.ui.drive.onTagColour
import com.hushos.app.ui.drive.tagColour
import com.hushos.app.ui.drive.whenText
import com.hushos.core.fileKindRank
import com.hushos.tokens.AlpineSpace
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberTopAppBarState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.hushos.app.data.drive.NameOrder
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.trust.SharedByMe
import kotlinx.coroutines.launch

/* Opens a decrypted file with whatever app handles its type. */
fun openWith(context: android.content.Context, uri: android.net.Uri, mime: String?, model: DriveViewModel? = null, name: String? = null, node: String? = null, workspace: String? = null) {
    val type = name?.let { mimeFor(it, mime) } ?: mime
    // Markdown opens in HushOS's own viewer, as on the web and iPhone: Android has no viewer of its own, and a
    // text editor shows the raw marks. Past the web's limit it goes to another app as before.
    if (model != null && name != null && com.hushos.app.data.editor.MarkdownDocument.handles(name, type) && sizeOf(context, uri)?.let { it <= com.hushos.app.data.editor.MarkdownDocument.LIMIT } == true) {
        model.read(name, uri, type, node, workspace)
        return
    }
    openElsewhere(context, uri, type, model, name)
}

/* The file's size from its provider, or null when it doesn't say. */
private fun sizeOf(context: android.content.Context, uri: android.net.Uri): Long? = runCatching {
    context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
    }
}.getOrNull()

/* To another app: the person's default for this type, or Android's own chooser. */
fun openElsewhere(context: android.content.Context, uri: android.net.Uri, type: String?, model: DriveViewModel? = null, name: String? = null) {
    // Straight to the app Android picks for this type: the person's default, or Android's own
    // "Just once / Always" when there is none, so a default sticks.
    val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type ?: "*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    if (context !is android.app.Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    // A kind nobody named (no type, or raw bytes) counts as none: apps that claim raw bytes (Google
    // Wallet's pass importer, for one) take the file and close without a word.
    val unknown = type == null || type == "application/octet-stream"
    if (model != null && unknown) { model.noApp(name ?: "this file", uri, type); return }
    try {
        context.startActivity(intent)
    } catch (error: android.content.ActivityNotFoundException) {
        // No app for this kind: HushOS says so and offers Send a copy, not the system's bare "No apps can perform this action".
        model?.noApp(name ?: "this file", uri, type)
    }
}

/*
 * Every tag list this phone reads, by place: My files, then each family folder whose top opened here ("<family> ›
 * <folder>", the family's own list). Each tag can be renamed, recoloured and removed (which asks first), with how many
 * items it names; a family folder's only while this phone may write there. Tags of the same name in two places are two
 * tags: each list is its own.
 */
@OptIn(ExperimentalMaterial3Api::class, androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
fun TagManagerSheet(model: DriveViewModel, state: DriveState, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    // Each place's new-tag field, by its workspace ("" for My files).
    var newNames by rememberSaveable { mutableStateOf(mapOf<String, String>()) }
    // A tag acted on, with the workspace of its list (null for My files).
    var renaming by retain { mutableStateOf<Pair<String?, com.hushos.app.data.drive.Tag>?>(null) }
    var renameDraft by rememberSaveable { mutableStateOf("") }
    var deleting by retain { mutableStateOf<Pair<String?, com.hushos.app.data.drive.Tag>?>(null) }
    var colouring by retain { mutableStateOf<Pair<String?, com.hushos.app.data.drive.Tag>?>(null) }
    LaunchedEffect(Unit) { model.refreshTags() }
    val places = model.families.tagPlaces()
    // A family folder's list as read; null while it loads or when it didn't open (its words then say so).
    val registryOf = { ws: String? -> if (ws == null) state.tags else state.tagsIn(ws) }
    Sheet(onDismissRequest = dismiss) {
        Text("Tags", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp))
        LazyColumn {
            // My files first, then each family folder: the family's list, which everyone in the family sees.
            val sections = listOf(Triple<String?, String, Boolean>(null, "My files", true)) + places.map { Triple(it.workspaceId, it.name, it.writable) }
            for ((ws, title, placeWritable) in sections) {
                val key = ws ?: ""
                if (places.isNotEmpty()) item(key = "place:$key") {
                    Text(title, style = MaterialTheme.typography.titleMedium, color = alpine.ink, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.fillMaxWidth().semantics { heading() }.padding(start = 24.dp, end = 24.dp, top = 16.dp, bottom = 4.dp))
                }
                val registry = registryOf(ws)
                if (registry == null) {
                    // Never another place's list in its stead: loading, or the words of why it didn't open.
                    val failed = ws?.let { state.familyTags[it.lowercase()] } as? FamilyTags.Unavailable
                    item(key = "state:$key") {
                        if (failed != null) Column(Modifier.padding(horizontal = 24.dp, vertical = 16.dp)) {
                            Text("Tags couldn’t be opened", style = MaterialTheme.typography.bodyLarge)
                            Text(failed.words, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                        } else SkeletonRows(2)
                    }
                    continue
                }
                val writable = placeWritable
                if (writable) item(key = "add:$key") {
                    val draft = newNames[key].orEmpty()
                    Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(value = draft, onValueChange = { newNames = newNames + (key to it) }, singleLine = true, label = { Text("New tag") }, modifier = Modifier.weight(1f))
                        androidx.compose.material3.FilledTonalButton(enabled = draft.isNotBlank(), onClick = { newNames = newNames - key; model.editTags(ws) { it.add(draft) } }, modifier = Modifier.padding(start = 8.dp)) { Text("Add") }
                    }
                }
                if (registry.tags.isEmpty()) item(key = "none:$key") {
                    Text(if (ws == null) "No tags yet. Tags group items across folders." else "No tags in this folder yet.", color = alpine.inkMuted, modifier = Modifier.padding(horizontal = 24.dp, vertical = 16.dp))
                }
                items(registry.tags, key = { "$key:${it.id}" }) { tag ->
                    val count = registry.nodesWith(tag.id).size
                    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 12.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (writable) IconButton(onClick = { colouring = ws to tag }) { TagDot(tag.colour, 18.dp) }
                        else Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { TagDot(tag.colour, 18.dp) }
                        Column(Modifier.weight(1f).padding(start = 4.dp)) {
                            Text(tag.name, style = MaterialTheme.typography.bodyLarge)
                            Text(if (count == 1) "1 item" else "$count items", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                        }
                        if (writable) {
                            IconButton(onClick = { renameDraft = tag.name; renaming = ws to tag }) { Icon(androidx.compose.material.icons.Icons.Outlined.Edit, "Rename ${tag.name}") }
                            IconButton(onClick = { deleting = ws to tag }) { Icon(androidx.compose.material.icons.Icons.Outlined.Delete, "Remove ${tag.name}") }
                        }
                    }
                }
            }
            if (places.isEmpty()) item(key = "note") {
                Text("Tags are only for you: people you share with never see them.",
                    style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(24.dp))
            }
        }
    }
    colouring?.let { (ws, tag) -> ColourDialog(tag.name, current = tag.colour, onPick = { colour -> colouring = null; model.editTags(ws) { it.recolour(tag.id, colour) } }, onDismiss = { colouring = null }) }
    renaming?.let { (ws, tag) ->
        AlertDialog(
            onDismissRequest = { renaming = null },
            title = { Text("Rename tag") },
            text = {
                OutlinedTextField(value = renameDraft, onValueChange = { renameDraft = it }, singleLine = true, label = { Text("Name") })
            },
            confirmButton = { TextButton(enabled = renameDraft.isNotBlank(), onClick = { val name = renameDraft; renaming = null; model.editTags(ws) { it.rename(tag.id, name) } }) { Text("Save") } },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text("Cancel") } },
        )
    }
    deleting?.let { (ws, tag) ->
        val count = registryOf(ws)?.nodesWith(tag.id)?.size ?: 0
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Remove “${tag.name}”?") },
            text = { Text("The tag comes off ${if (count == 1) "1 item" else "$count items"} and leaves ${if (ws == null) "your list" else "the family’s list"}. The items themselves aren’t touched.") },
            confirmButton = { TextButton(onClick = { deleting = null; model.editTags(ws) { it.remove(tag.id) } }) { Text("Remove tag", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
}

/* The swatches the web offers, as round swatches with a check, or a custom colour typed as a hex. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ColourDialog(name: String, current: String, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    val alpine = Alpine.colors
    var choice by rememberSaveable { mutableStateOf(current) }
    // The field holds a colour of the tag's own; a swatch's hex is shown by its tick, not typed out.
    var hex by rememberSaveable { mutableStateOf(if (current.startsWith("#") && current !in OFFERED_TAG_COLOURS) current else "") }
    val hexColour = Regex("^#[0-9a-fA-F]{6}$")
    // A custom colour half typed is not saved as the last one that was whole.
    val typedWrong = hex.isNotEmpty() && !hexColour.matches(hex)
    val valid = !typedWrong && (choice in OFFERED_TAG_COLOURS || hexColour.matches(choice))
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Tag colour") },
        text = {
            Column {
                Text("For “$name”", modifier = Modifier.padding(bottom = 16.dp))
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    for (colour in OFFERED_TAG_COLOURS) {
                        val on = colour == choice
                        Box(
                            Modifier.size(44.dp)
                                .then(if (on) Modifier.border(2.dp, alpine.ink, CircleShape) else Modifier)
                                .padding(4.dp).background(tagColour(colour), CircleShape).clip(CircleShape)
                                .selectable(selected = on, role = androidx.compose.ui.semantics.Role.RadioButton) { choice = colour; hex = "" }
                                .semantics { contentDescription = com.hushos.app.data.drive.TagRegistry.colourName(colour) },
                            contentAlignment = Alignment.Center,
                        ) { if (on) Icon(Icons.Outlined.Check, null, tint = onTagColour(colour), modifier = Modifier.size(20.dp)) }
                    }
                }
                OutlinedTextField(
                    value = hex, onValueChange = { hex = it.trim(); if (hexColour.matches(hex)) choice = hex.lowercase() },
                    singleLine = true, label = { Text("Custom colour") }, placeholder = { Text("#7c5cbf") },
                    isError = typedWrong, supportingText = if (typedWrong) ({ Text("Enter a colour like #7c5cbf.") }) else null,
                    leadingIcon = if (choice.startsWith("#") && choice !in OFFERED_TAG_COLOURS) ({ TagDot(choice, 18.dp) }) else null,
                    modifier = Modifier.padding(top = 16.dp).fillMaxWidth(),
                )
            }
        },
        confirmButton = { TextButton(enabled = valid, onClick = { onPick(choice) }) { Text("Use colour") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/*
 * Trash, as the board draws it on every client: a line saying how long things
 * stay, rows saying where each was and when it went, a tap for the item's sheet
 * (Restore, or Restore to its place's top when its folder is gone, and Delete forever,
 * which asks), long press to select, and Empty Trash, which asks with the count.
 *
 * The one Trash: My files' and, for someone in a family, the family folders' beside it (TrashPlace). What differs is the
 * place's: its rows, the words about the family, and the rows in folders this phone can't change, which offer nothing, take
 * no part in a selection and stay through Empty Trash, as the line under the list says.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TrashScreen(model: DriveViewModel, state: DriveState, onBack: (() -> Unit)? = null) {
    val alpine = Alpine.colors
    val family = model.families.trashFamily
    var showsFamily by rememberSaveable { mutableStateOf(false) }
    val place = family?.takeIf { showsFamily }?.let { TrashPlace.Family(it.id) } ?: TrashPlace.Mine
    val shown = state.trashes[place] ?: TrashState()
    val rows = shown.list.rows
    val plan = EmptyTrashPlan.of(shown.list) { model.trashRefused(state, it) }
    var confirmEmpty by rememberSaveable { mutableStateOf(false) }
    var selected by retain { mutableStateOf<com.hushos.app.data.vault.TrashItem?>(null) }
    var deleting by retain { mutableStateOf<com.hushos.app.data.vault.TrashItem?>(null) }
    // Rows picked to restore or delete together; a long press starts it, as in Files.
    var picked by retain { mutableStateOf<Set<String>>(emptySet()) }
    var confirmMany by rememberSaveable { mutableStateOf(false) }
    val ids = plan.going.map { it.item.id }.toSet()
    // Rows restored or deleted, here or elsewhere, and rows this phone can't change any more, leave the selection.
    LaunchedEffect(ids) { picked = picked intersect ids }
    val chosen = plan.going.filter { it.item.id in picked }
    // The other list, or the family gone from this phone: nothing asked for in the last one is answered in this one.
    var was by retain { mutableStateOf<TrashPlace>(place) }
    LaunchedEffect(place) {
        if (was == place) return@LaunchedEffect
        picked = emptySet(); selected = null; deleting = null; confirmMany = false; confirmEmpty = false
        model.clearRestoreProblem(was)
        was = place
    }
    BackHandler(enabled = picked.isNotEmpty()) { picked = emptySet() }
    // Read again on the other list, and as the family's folders open here or stop opening; the list beside it too, so
    // switching shows it at once.
    val areas = family?.let { model.families.shown[it.id] }?.areas?.map { it.workspaceId to it.openable }
    LaunchedEffect(place, areas, family?.let { model.families.states[it.id] } == null) {
        model.refreshTrash(place).join()
        if (family != null) model.refreshTrash(if (place == TrashPlace.Mine) TrashPlace.Family(family.id) else TrashPlace.Mine)
    }
    // A partial restore's banner lasts while Trash is open: leaving clears it, a rotation or a theme change doesn't.
    val activity = LocalContext.current.let { generateSequence(it) { c -> (c as? android.content.ContextWrapper)?.baseContext }.filterIsInstance<android.app.Activity>().firstOrNull() }
    val leaving by androidx.compose.runtime.rememberUpdatedState(place)
    androidx.compose.runtime.DisposableEffect(Unit) { onDispose { if (activity?.isChangingConfigurations != true) model.clearRestoreProblem(leaving) } }
    Scaffold(contentWindowInsets = androidx.compose.foundation.layout.WindowInsets(0), topBar = {
        if (picked.isNotEmpty()) TopAppBar(
            title = { Text("${picked.size} selected") },
            navigationIcon = { IconButton(onClick = { picked = emptySet() }) { Icon(Icons.Outlined.Close, "Done") } },
            actions = {
                val busy = shown.working.isNotEmpty()
                if (picked.size < ids.size) IconButton(enabled = !busy, onClick = { picked = ids }) { Icon(Icons.Outlined.Checklist, "Select all") }
                IconButton(enabled = !busy && chosen.isNotEmpty(), onClick = { model.restoreTrash(place, chosen); picked = emptySet() }) { Icon(Icons.Outlined.Restore, "Restore") }
                IconButton(enabled = !busy && chosen.isNotEmpty(), onClick = { confirmMany = true }) { Icon(Icons.Outlined.DeleteForever, "Delete forever") }
            },
        ) else DestinationBar("Trash", onBack = onBack) {
            if (shown.emptying == null && TrashWords.empties(plan, place)) TextButton(onClick = { confirmEmpty = true }) { Text("Empty Trash") }
        }
    }) { padding ->
        Column(Modifier.padding(padding)) {
        if (state.unreachable) OfflineCapsule()
        if (family != null) SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) {
            SegmentedButton(selected = place == TrashPlace.Mine, onClick = { showsFamily = false },
                shape = SegmentedButtonDefaults.itemShape(0, 2)) { Text("My files", maxLines = 1) }
            SegmentedButton(selected = place != TrashPlace.Mine, onClick = { showsFamily = true },
                shape = SegmentedButtonDefaults.itemShape(1, 2)) {
                Text(family.name.trim().ifEmpty { "Family" }, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
            }
        }
        PullToRefreshBox(isRefreshing = shown.refreshing, onRefresh = { model.refreshTrash(place, pulled = true) }, modifier = Modifier.weight(1f)) {
            // Clear of the control above it, as on iOS.
            val whole = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(top = AlpineSpace.S12)
            val problem = shown.problem
            if (rows.isEmpty() && problem != null) EmptyState("The Trash couldn’t be opened", "$problem Nothing in it has been deleted.", modifier = whole) {
                androidx.compose.material3.FilledTonalButton(onClick = { model.refreshTrash(place, pulled = true) }) { Text("Try again") }
            } else if (rows.isEmpty() && shown.loaded && shown.list.isEmpty) EmptyState("Trash is empty", TrashWords.empty(place), modifier = whole)
            else if (!shown.loaded) SkeletonRows(3)
            else LazyColumn(Modifier.fillMaxSize()) {
                // Emptying: the count and a bar under the top bar; otherwise how long things stay.
                val emptying = shown.emptying
                if (emptying != null) item(key = "emptying") {
                    Column(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S3).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                        verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                        Row(Modifier.fillMaxWidth()) {
                            Text("Emptying the Trash…", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                            Text("${emptying.first} of ${emptying.second}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                        }
                        LinearProgressIndicator(progress = { if (emptying.second == 0) 1f else emptying.first / emptying.second.toFloat() }, modifier = Modifier.fillMaxWidth(),
                            color = alpine.primary, trackColor = alpine.tint, drawStopIndicator = {})
                    }
                } else if (rows.isNotEmpty()) item(key = "retention") {
                    Text(TrashWords.kept(place), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                        modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
                }
                shown.restoreProblem?.let { partial ->
                    item(key = "restore-problem") {
                        RestoreProblemBanner(partial, retry = { model.restoreTrash(place, partial.failed.map { it.first }) }, dismiss = { model.clearRestoreProblem(place) })
                    }
                }
                items(rows, key = { it.item.id }) { entry ->
                    // Mid-way through a restore or delete, or while the whole trash empties, a row takes no second action;
                    // only the row being deleted spins.
                    val spinning = entry.item.id in shown.working
                    val failed = shown.restoreProblem?.failed?.any { it.first.item.id == entry.item.id } == true
                    val idle = shown.emptying == null && !spinning && entry.item.id in ids
                    val toggle = { picked = if (entry.item.id in picked) picked - entry.item.id else picked + entry.item.id }
                    NodeRow(
                        model, state, entry.item,
                        onClick = { if (idle) { if (picked.isNotEmpty()) toggle() else selected = entry } },
                        onLongClick = { if (idle) toggle() },
                        note = if (failed) "Couldn’t be restored" else trashLine(entry), noteIsProblem = failed, working = spinning, selected = entry.item.id in picked,
                    )
                }
                // Why some rows offer nothing and stay, or why some folders' Trash is missing.
                TrashWords.stays(plan)?.let { stays ->
                    item(key = "stays") {
                        Text(stays, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(AlpineSpace.S4))
                    }
                }
            }
        }
        }
    }
    selected?.let { entry ->
        Sheet(onDismissRequest = { selected = null }) {
            Column(Modifier.padding(bottom = AlpineSpace.S4)) {
                ItemHeader(model, state, entry.item, subtitle = trashLine(entry))
                HorizontalDivider(Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1), color = alpine.divider)
                if (entry.item.id in ids) {
                    TrashSheetRow(
                        if (entry.parentTrashed) "Restore to ${model.trashTop(entry).second}" else "Restore",
                        if (entry.parentTrashed) "Its folder “${entry.wasIn ?: "its folder"}” is in the Trash too." else entry.wasIn?.let { "Back to $it" },
                        Icons.Outlined.Restore,
                    ) { model.restoreTrash(place, listOf(entry)); selected = null }
                    TrashSheetRow("Delete forever", null, Icons.Outlined.DeleteForever, danger = true) { deleting = entry; selected = null }
                }
            }
        }
    }
    deleting?.let { entry ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete “${entry.item.name}” forever?") },
            text = { Text(TrashWords.delete(listOf(entry), place)) },
            confirmButton = { TextButton(onClick = { model.purgeTrash(place, listOf(entry)); deleting = null }) { Text("Delete forever", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
    if (confirmMany && chosen.isNotEmpty()) {
        AlertDialog(
            onDismissRequest = { confirmMany = false },
            title = { Text(if (chosen.size == 1) "Delete “${chosen[0].item.name}” forever?" else "Delete ${chosen.size} items forever?") },
            text = { Text(TrashWords.delete(chosen, place)) },
            confirmButton = { TextButton(onClick = { model.purgeTrash(place, chosen); confirmMany = false; picked = emptySet() }) { Text("Delete forever", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { confirmMany = false }) { Text("Cancel") } },
        )
    }
    if (confirmEmpty && TrashWords.empties(plan, place)) {
        AlertDialog(
            onDismissRequest = { confirmEmpty = false },
            title = { Text(TrashWords.emptyTitle(place, inFamily = family != null)) },
            text = { Text(TrashWords.emptying(plan, place, inFamily = family != null)) },
            confirmButton = { TextButton(onClick = { model.emptyTrash(place); confirmEmpty = false }) { Text("Empty Trash", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { confirmEmpty = false }) { Text("Cancel") } },
        )
    }
}

/*
 * A batch restore that partly failed, as the board draws it: it stays until dismissed,
 * saying what came back, what didn't and why, what to do, and where an orphan went.
 */
@Composable
private fun RestoreProblemBanner(problem: RestoreProblem, retry: () -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(16.dp)
    val why = if (problem.offline) " because the connection dropped. Try again once you’re back online." else ". " + (problem.failed.firstOrNull()?.second ?: "Try again.")
    val failedLine = (if (problem.failed.size == 1) "“${problem.failed[0].first.item.name}” couldn’t be restored" else "${problem.failed.size} items couldn’t be restored") + why
    val movedLine = problem.moved.firstOrNull()?.let { (item, folder, top) ->
        if (problem.moved.size == 1) "“${item.name}” went back to $top, because its folder${folder?.let { " “$it”" } ?: ""} is still in the Trash."
        else "${problem.moved.size} items went back to ${TrashWords.one(problem.moved.map { it.third })}, because their folders are still in the Trash."
    }
    Column(
        Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S2).fillMaxWidth()
            .background(alpine.dangerSoft, shape)
            .then(if (alpine.high) Modifier.border(1.dp, alpine.edge, shape) else Modifier)
            .semantics(mergeDescendants = false) { liveRegion = LiveRegionMode.Polite }
            .padding(start = AlpineSpace.S4, end = AlpineSpace.S2, top = AlpineSpace.S4, bottom = AlpineSpace.S2),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("Restored ${problem.restored} of ${problem.total}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = alpine.danger)
        Text(failedLine, style = MaterialTheme.typography.bodyMedium, color = alpine.ink, modifier = Modifier.padding(end = AlpineSpace.S2))
        movedLine?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(end = AlpineSpace.S2)) }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2, Alignment.End)) {
            TextButton(onClick = dismiss) { Text("Dismiss") }
            androidx.compose.material3.FilledTonalButton(onClick = retry) { Text("Try again") }
        }
    }
}

/* "Was in Work · Trashed today": where it was and when it went, so Restore isn't a guess. */
private fun trashLine(entry: com.hushos.app.data.vault.TrashItem): String {
    val trashed = entry.item.node.trashedAt?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() }
        ?.let { whenText(it) }?.let { if (it.startsWith("Today")) "today" else if (it == "Yesterday") "yesterday" else it }
    return listOfNotNull(entry.wasIn?.let { "Was in $it" }, trashed?.let { "Trashed $it" }).joinToString(" · ")
}

/* A trashed item's sheet row: the action and, under it, where it goes. */
@Composable
private fun TrashSheetRow(label: String, detail: String?, icon: androidx.compose.ui.graphics.vector.ImageVector, danger: Boolean = false, onClick: () -> Unit) {
    val alpine = Alpine.colors
    val color = if (danger) alpine.danger else alpine.ink
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = onClick).padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = color)
        Column(Modifier.padding(start = AlpineSpace.S4)) {
            Text(label, style = MaterialTheme.typography.bodyLarge, color = color)
            detail?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
        }
    }
}

fun sortLabel(key: String) = when (key) { "modified" -> "Changed"; "size" -> "Size"; "kind" -> "Kind"; else -> "Name" }

/*
 * Orders a folder's items by `key`; folders come first whichever key is chosen, as every drive does it.
 * Kind groups files by the core's kind order (fileKindRank: alphabetical by kind, Other last), then by name.
 * Reversed, the kinds go the other way and the names within each stay A to Z, as on the web; folders are one
 * kind, so a folder named "Shots.zip" stays with the folders. The core is asked once per type of file, not per file.
 */
fun sortItems(items: List<Opened>, key: String, ascending: Boolean): List<Opened> {
    val byName = NameOrder.byName
    if (key == "kind") {
        val byRank = compareBy<Pair<Opened, Int>> { it.second }
        // A file's kind goes by what follows the last dot of its name (fileKindRank), nothing for a name that starts with it.
        val ranks = HashMap<String, Int>()
        fun rank(name: String) = ranks.getOrPut(if (name.lastIndexOf('.') > 0) name.substringAfterLast('.') else "") { fileKindRank(name).toInt() }
        return items.map { it to if (it.isFolder) 0 else rank(it.name) }
            .sortedWith(compareBy<Pair<Opened, Int>> { !it.first.isFolder }.then(if (ascending) byRank else byRank.reversed()).then(compareBy(byName) { it.first }))
            .map { it.first }
    }
    val byKey: Comparator<Opened> = when (key) {
        "modified" -> compareBy<Opened> { it.modifiedMillis ?: Long.MIN_VALUE }.then(byName)
        "size" -> compareBy<Opened> { it.size ?: 0L }.then(byName)
        else -> byName
    }
    return items.sortedWith(compareBy<Opened> { !it.isFolder }.then(if (ascending) byKey else byKey.reversed()))
}
