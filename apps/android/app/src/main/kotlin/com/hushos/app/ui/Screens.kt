package com.hushos.app.ui

import com.hushos.app.ui.sharing.RunAsk
import com.hushos.app.ui.sharing.AskedAgain
import com.hushos.app.ui.sharing.AskedLoss
import com.hushos.app.ui.sharing.LossLine
import com.hushos.app.ui.sharing.WaitingLoss
import com.hushos.app.ui.sharing.rememberAsking
import com.hushos.app.ui.sharing.rememberLoss
import com.hushos.app.ui.drive.Leaving
import com.hushos.app.ui.drive.Fetched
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
import androidx.compose.foundation.clickable
import androidx.compose.material.icons.outlined.Delete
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
import com.hushos.app.ui.drive.ItemHeader
import com.hushos.app.ui.drive.NodeRow
import com.hushos.app.ui.drive.OFFERED_TAG_COLOURS
import com.hushos.app.ui.drive.RestoreProblem
import com.hushos.app.ui.drive.TrashAgain
import com.hushos.app.ui.drive.TrashPlace
import com.hushos.app.ui.drive.TrashState
import com.hushos.app.ui.drive.TrashWords
import com.hushos.app.ui.drive.mimeFor
import com.hushos.app.ui.drive.onTagColour
import com.hushos.app.ui.drive.tagColour
import com.hushos.app.ui.drive.whenText
import com.hushos.core.fileKindRank
import com.hushos.core.WaitingTold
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
import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.drive.TrashShown
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.trust.SharedByMe
import kotlinx.coroutines.launch

/*
 * Whether a file opens in HushOS's own viewers, whatever app claims its type. Markdown does, as on the web and iPhone: Android has
 * no viewer of its own, and a text editor shows the raw marks. Text, code and tables too (an earlier version, a file behind a
 * link): few phones have an app for them. Past the web's limit, or of a size nobody knows, it goes to another app.
 */
fun readsHere(file: Leaving, size: Long?): Boolean = size != null &&
    (com.hushos.app.data.editor.MarkdownDocument.let { it.handles(file.name, file.mime) && size <= it.LIMIT } || com.hushos.app.ui.viewers.Reader.takes(file.name, file.mime, size))

/* Opens a decrypted file with whatever app handles its type. */
fun openWith(context: android.content.Context, uri: android.net.Uri, file: Leaving, model: DriveViewModel, workspace: String? = null, marked: Pair<Opened, com.hushos.app.data.drive.VersionListView>? = null) {
    if (readsHere(file, sizeOf(context, uri))) return model.read(uri, file, workspace, marked)
    openElsewhere(context, uri, file, model)
}

fun openWith(context: android.content.Context, copy: Fetched, model: DriveViewModel) =
    copy.use { openWith(context, copy.uri, copy.file, model, copy.row.node.workspaceId, copy.version?.let { copy.row to it }) }

/* The file's size from its provider, or null when it doesn't say. */
private fun sizeOf(context: android.content.Context, uri: android.net.Uri): Long? = runCatching {
    context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
    }
}.getOrNull()

/* To another app, asked about first where it should be (AddLinksModel.handOver): the person's default for this type, or Android's own chooser. */
fun openElsewhere(context: android.content.Context, uri: android.net.Uri, file: Leaving, model: DriveViewModel) = model.addLinks.handOver(listOf(uri to file), RunAsk.Way.OPEN) {
    val type = file.mime
    // Straight to the app Android picks for this type: the person's default, or Android's own
    // "Just once / Always" when there is none, so a default sticks.
    val from = startsFrom(context)
    val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type ?: "*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    if (from !is android.app.Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    // A kind nobody named (no type, or raw bytes) counts as none: apps that claim raw bytes (Google
    // Wallet's pass importer, for one) take the file and close without a word.
    val unknown = type == null || type == "application/octet-stream"
    if (unknown) {
        model.noApp(uri, file)
        return@handOver false
    }
    try {
        from.startActivity(intent)
        true
    } catch (error: android.content.ActivityNotFoundException) {
        // No app for this kind: HushOS says so and offers Send a copy, not the system's bare "No apps can perform this action".
        model.noApp(uri, file)
        false
    }
}

/* Copies to the share sheet, asked about first where they should be. `still`: whether they may leave now, asked last. */
fun sendFiles(context: android.content.Context, files: List<Pair<android.net.Uri, Leaving>>, model: DriveViewModel, still: () -> Boolean = { true }) = model.addLinks.handOver(files, RunAsk.Way.SEND) {
    if (!still()) return@handOver false
    val from = startsFrom(context)
    val types = files.map { it.second.mime }
    val send = if (files.size == 1) Intent(Intent.ACTION_SEND).setType(types[0] ?: "*/*").putExtra(Intent.EXTRA_STREAM, files[0].first)
    else Intent(Intent.ACTION_SEND_MULTIPLE).setType(types.map { it?.substringBefore('/') }.distinct().singleOrNull()?.let { "$it/*" } ?: "*/*")
        .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(files.map { it.first }))
    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    val chooser = shareChooser(from, send, files.singleOrNull()?.second?.name ?: "${files.size} files")
    if (from !is android.app.Activity) chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { from.startActivity(chooser) }.isSuccess
}

/* The screen it was asked from, or the app where that one is gone since (the phone was turned under a question). */
private fun startsFrom(context: android.content.Context): android.content.Context = if ((context as? android.app.Activity)?.isDestroyed == true) context.applicationContext else context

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
                    for (colour in OFFERED_TAG_COLOURS) com.hushos.app.ui.drive.Swatch(colour, selected = colour == choice) { choice = colour; hex = "" }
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
    val rows = shown.rows
    val plan = EmptyTrashPlan.of(shown.list) { model.trashRefused(state, it) }
    // Where the next question goes, when the server refuses the answer to this one for files that came in through links.
    val asking = rememberAsking<TrashAgain>(place)
    var confirmEmpty by rememberSaveable { mutableStateOf(false) }
    var selected by retain { mutableStateOf<com.hushos.app.data.vault.TrashItem?>(null) }
    var deleting by retain { mutableStateOf<com.hushos.app.data.vault.TrashItem?>(null) }
    // Rows picked to restore or delete together; a long press starts it, as in Files.
    var picked by retain { mutableStateOf<Set<String>>(emptySet()) }
    var confirmMany by rememberSaveable { mutableStateOf(false) }
    val ids = plan.changeable.map { it.item.id }.toSet()
    // Rows restored or deleted, here or elsewhere, and rows this phone can't change any more, leave the selection.
    LaunchedEffect(ids) { picked = picked intersect ids }
    val chosen = plan.changeable.filter { it.item.id in picked }
    // All of it can be restored; not all of it need be this person's to delete.
    val deletable = chosen.filter { it.mayDelete }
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
        // The same bar as Files': Clear selection, the count, Restore and Delete forever, and More with Select all.
        if (picked.isNotEmpty()) com.hushos.app.ui.drive.SelectionTopBar(
            count = picked.size,
            total = ids.size,
            onClear = { picked = emptySet() },
            onSelectAll = { picked = ids },
            // A selection here is only its picked rows, so with none left it ends.
            onDeselectAll = { picked = emptySet() },
            // The rows being restored or deleted are never the ones picked now, so this selection can still be let go.
            enabled = shown.working.isEmpty(),
            clearEnabled = true,
            actions = listOfNotNull(
                com.hushos.app.ui.drive.SelectionAction("Restore", Icons.Outlined.Restore, enabled = chosen.isNotEmpty()) { model.restoreTrash(place, chosen); picked = emptySet() },
                com.hushos.app.ui.drive.SelectionAction("Delete forever", Icons.Outlined.DeleteForever, enabled = true, danger = true) { confirmMany = true }.takeIf { deletable.isNotEmpty() },
            ),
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
            if (rows.isEmpty() && !shown.loaded && state.unloaded && place == TrashPlace.Mine) com.hushos.app.ui.UnloadedState(whole, again = model::loadAgain)
            else if (rows.isEmpty() && problem != null) EmptyState("The Trash couldn’t be opened", if (shown.emptied) problem else "$problem Nothing in it has been deleted.", modifier = whole) {
                androidx.compose.material3.FilledTonalButton(onClick = { model.refreshTrash(place, pulled = true) }) { Text("Try again") }
            } else if (rows.isEmpty() && shown.loaded && shown.list.isEmpty) EmptyState("Trash is empty", TrashWords.EMPTY, modifier = whole)
            else if (rows.isEmpty() && !shown.loaded) SkeletonRows(3)
            else LazyColumn(Modifier.fillMaxSize()) {
                // Emptying: the count and a bar under the top bar; otherwise how long things stay.
                val emptying = shown.emptying
                if (emptying != null) item(key = "emptying") {
                    Column(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S3).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                        verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                        Row(Modifier.fillMaxWidth()) {
                            Text("Emptying the Trash…", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                            if (emptying.second > 0) Text("${emptying.first} of ${emptying.second}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                        }
                        if (emptying.second == 0) LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = alpine.primary, trackColor = alpine.tint)
                        else LinearProgressIndicator(progress = { emptying.first / emptying.second.toFloat() }, modifier = Modifier.fillMaxWidth(),
                            color = alpine.primary, trackColor = alpine.tint, drawStopIndicator = {})
                    }
                } else if (!shown.loaded && problem != null) item(key = "problem") {
                    Row(Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
                        Text(problem, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.weight(1f))
                        TextButton(onClick = { model.refreshTrash(place, pulled = true) }) { Text("Try again") }
                    }
                } else if (rows.isNotEmpty()) item(key = "retention") {
                    Text(TrashWords.KEPT, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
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
                        note = if (failed) "Couldn’t be restored" else trashLine(entry, AddLinkWords.stays(model.addLinks.waitingIn(entry))), noteIsProblem = failed, working = spinning, selected = entry.item.id in picked,
                    )
                }
                // Why some rows offer nothing and stay, or why some folders' Trash is missing.
                TrashWords.stays(plan, waits = model.addLinks.keepsTrash != false)?.let { stays ->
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
                ItemHeader(model, state, entry.item, subtitle = trashLine(entry, AddLinkWords.stays(model.addLinks.waitingIn(entry))))
                HorizontalDivider(Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1), color = alpine.divider)
                if (entry.item.id in ids) {
                    TrashSheetRow(
                        if (entry.parentTrashed) "Restore to ${model.trashTop(entry).second}" else "Restore",
                        if (entry.parentTrashed) "Its folder “${entry.wasIn ?: "its folder"}” is in the Trash too." else entry.wasIn?.let { "Back to $it" },
                        Icons.Outlined.Restore,
                    ) { model.restoreTrash(place, listOf(entry)); selected = null }
                    if (entry.mayDelete) TrashSheetRow("Delete forever", null, Icons.Outlined.DeleteForever, danger = true) { deleting = entry; selected = null }
                }
            }
        }
    }
    deleting?.let { entry ->
        DeleteForeverQuestion(model, listOf(entry), TrashWords.delete(listOf(entry), place), cancel = { deleting = null }) { told -> deleting = null; model.purgeTrash(place, listOf(entry), told, asking) }
    }
    if (confirmMany && deletable.isNotEmpty())
        DeleteForeverQuestion(model, deletable, TrashWords.deletePicked(chosen, place), cancel = { confirmMany = false }) { told ->
            confirmMany = false; picked = emptySet(); model.purgeTrash(place, deletable, told, asking)
        }
    if (confirmEmpty && place is TrashPlace.Family && TrashWords.empties(plan, place)) {
        val loss = rememberLoss(place to plan.going.map { it.item.id }) { model.addLinks.lossOfTrash(plan.going) }
        EmptyTrashQuestion(TrashWords.emptyTitle(place, inFamily = true), TrashWords.emptying(plan), loss, loss.known, cancel = { confirmEmpty = false }) {
            confirmEmpty = false; model.emptyTrash(place, plan.going, loss.told, asking)
        }
    }
    if (confirmEmpty && place == TrashPlace.Mine) EmptyOwnTrashQuestion(model, cancel = { confirmEmpty = false }) { asked -> confirmEmpty = false; model.emptyOwnTrash(asked, asking = asking) }
    // Refused for what came in through links: asked again, once nothing else is being asked.
    if (deleting == null && !confirmMany && !confirmEmpty) when (val refused = asking.question) {
        null -> {}
        is TrashAgain.Everything -> EmptyOwnTrashQuestion(model, refused, cancel = asking::close) { asked -> asking.close(); model.emptyOwnTrash(asked, asking = asking) }
        is TrashAgain.Rows -> DeleteForeverQuestion(model, refused.rows, TrashWords.delete(refused.rows, place), cancel = asking::close, refused.again) { told ->
            asking.close(); model.purgeTrash(place, refused.rows, told, asking)
        }
    }
}

/*
 * What the question below was opened with. It stays as the phone is turned or folded: nobody presses a number they haven't read. Read
 * anew for the next question, and for each try at what waits from links.
 */
private class OwnTrashAsked(private val refused: TrashAgain.Everything?) {
    val loss = AskedLoss(refused?.again)
    var shown by mutableStateOf<TrashShown?>(null)
        private set
    private var readIn: Int? = null

    suspend fun read(model: DriveViewModel) {
        val now = loss.tries
        if (readIn != now) { shown = model.trashNow(); readIn = now }
        if (loss.loss != null) return
        val figures = shown ?: return
        if (figures.nothing) { loss.loss = WaitingLoss.NONE; return }
        val found = model.addLinks.lossOfOwnTrash(figures.upTo)
        // Links switched off: the server no longer says what waits, but refuses what would take it. What it said then is all there is.
        if (found == null && refused != null) shown = TrashShown.refused(refused.upTo, refused.again.refusal.waiting)
        loss.loss = found ?: refused?.let { WaitingLoss.of(it.again.refusal.waiting) } ?: WaitingLoss.NONE
    }
}

/*
 * Asked wherever My files' Trash can be emptied. Its figures are read anew each time this opens, and it can't be answered until then:
 * what `empty` is given is what this said. What waits from links is read after them, by the same mark, so neither counts a folder the
 * other doesn't. `refused`: asked again, after that refusal.
 */
@Composable
internal fun EmptyOwnTrashQuestion(model: DriveViewModel, refused: TrashAgain.Everything? = null, cancel: () -> Unit, empty: (TrashShown) -> Unit) {
    val asked = retain(refused) { OwnTrashAsked(refused) }
    val (loss, shown) = asked.loss to asked.shown
    LaunchedEffect(asked, loss.tries) { asked.read(model) }
    EmptyTrashQuestion(TrashWords.emptyTitle(TrashPlace.Mine, inFamily = model.families.trashFamily != null), (shown ?: TrashShown.EVERYTHING).says,
        loss, enabled = loss.known && shown?.nothing == false, cancel) { shown?.let { empty(it.telling(loss.told)) } }
}

@Composable
private fun EmptyTrashQuestion(title: String, words: String, loss: AskedLoss, enabled: Boolean, cancel: () -> Unit, empty: () -> Unit) =
    TrashQuestion(title, words, loss, "Empty Trash", enabled, cancel, empty)

/* `delete` is given what this said waits in them. `refused`: asked again, after that refusal. */
@Composable
private fun DeleteForeverQuestion(model: DriveViewModel, rows: List<TrashItem>, words: String, cancel: () -> Unit, refused: AskedAgain? = null, delete: (List<WaitingTold>) -> Unit) {
    val loss = rememberLoss(rows.map { it.item.id }, refused) { model.addLinks.lossOfTrash(rows) }
    TrashQuestion(if (rows.size == 1) "Delete “${rows[0].item.name}” forever?" else "Delete ${rows.size} items forever?", words, loss, "Delete forever", loss.known, cancel) { delete(loss.told) }
}

/* What a deletion says, and what it takes of what was sent through links and isn't added yet. */
@Composable
private fun TrashQuestion(title: String, words: String, loss: AskedLoss, action: String, enabled: Boolean, cancel: () -> Unit, delete: () -> Unit) = AlertDialog(
    onDismissRequest = cancel,
    title = { Text(title) },
    text = {
        Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
            Text(words)
            LossLine(loss)
        }
    },
    confirmButton = { TextButton(enabled = enabled, onClick = delete) { Text(action, color = if (enabled) Alpine.colors.danger else Alpine.colors.inkMuted) } },
    dismissButton = { TextButton(onClick = cancel) { Text("Cancel") } },
)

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
    val movedLine = problem.moved.firstOrNull()?.let { (item, _, top) ->
        if (problem.moved.size == 1) "“${item.name}” went back to $top: its folder is still in the Trash."
        else "${problem.moved.size} items went back to ${TrashWords.one(problem.moved.map { it.third })}: their folders are still in the Trash."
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

/* "Was in Work · Trashed today": where it was and when it went, so Restore isn't a guess. Under it, what keeps it there longer. */
private fun trashLine(entry: com.hushos.app.data.vault.TrashItem, stays: String?): String {
    val trashed = entry.item.node.trashedAt?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() }
        ?.let { whenText(it) }?.let { if (it.startsWith("Today")) "today" else if (it == "Yesterday") "yesterday" else it }
    return listOfNotNull(entry.wasIn?.let { "Was in $it" }, trashed?.let { "Trashed $it" }).joinToString(" · ") + (stays?.let { "\n$it" } ?: "")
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
