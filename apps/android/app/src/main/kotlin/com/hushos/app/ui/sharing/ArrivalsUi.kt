package com.hushos.app.ui.sharing

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.DriveFileMove
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.LibraryAdd
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.drive.AsideFile
import com.hushos.app.data.drive.FolderAt
import com.hushos.app.data.drive.NameOrder
import com.hushos.app.data.drive.TakingIn
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SentBy
import com.hushos.app.ui.Button
import com.hushos.app.ui.drive.SentLine
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.Mark
import com.hushos.app.ui.drive.SheetRow
import com.hushos.app.ui.drive.capabilitiesOf
import com.hushos.app.ui.drive.formatBytes
import com.hushos.app.ui.drive.needsLoad
import com.hushos.app.ui.drive.placeOf
import com.hushos.app.ui.drive.FolderCapabilities
import com.hushos.tokens.AlpineRadius
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

/*
 * What came through this person's links that let people add files (docs/editable-links-design.md 3), on screen: how many are
 * being added to a folder, what couldn't be and what to do with it, what a deletion would take of it, and the question before
 * a file that can run leaves HushOS. The rounds are TakingIn's.
 */

// In a folder and on Home.

/* "Adding 3 files", and what couldn't be added. On Home, `folderId` null: what couldn't be, of every folder. */
@Composable
fun ArrivalsLine(model: DriveViewModel, state: DriveState, folderId: String?) {
    val alpine = Alpine.colors
    val addingAll by model.addLinks.takingIn.adding.collectAsStateWithLifecycle()
    val asideAll by model.addLinks.takingIn.aside.collectAsStateWithLifecycle()
    val at = folderId?.lowercase()
    val adding = at?.let { addingAll[it] } ?: 0
    val aside = if (at == null) asideAll else asideAll.filter { it.linkFolderId == at || it.at.folderId == at }
    var reviewing by retain { mutableStateOf(false) }
    // Nothing left to review: what comes later is looked at when asked for.
    LaunchedEffect(aside.isEmpty()) { if (aside.isEmpty()) reviewing = false }
    if (adding == 0 && aside.isEmpty()) return
    Column(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S4, bottom = AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        if (adding > 0) Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            Text("Adding ${AddLinkWords.files(adding)}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
        }
        if (aside.isNotEmpty()) Row(Modifier.fillMaxWidth().background(alpine.fill, RoundedCornerShape(AlpineRadius.Card)).padding(start = AlpineSpace.S4, end = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
            Text("${AddLinkWords.files(aside.size)} ${if (aside.all { it.by.isNotEmpty() }) "came through a link" else "couldn’t be added"}",
                style = MaterialTheme.typography.bodyMedium, color = alpine.ink, modifier = Modifier.weight(1f))
            TextButton(onClick = { reviewing = true }) { Text("Review") }
        }
    }
    if (reviewing && aside.isNotEmpty()) Sheet(onDismissRequest = { reviewing = false }, full = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            Text("Sent through a link", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = AlpineSpace.S6))
            for (group in AsideFile.groups(aside)) key(group.id) { AsideGroup(model, state, group) }
        }
    }
}

/* One folder's, for one reason. What it asks is of the very files it named: others here now, and the question is gone. */
@Composable
private fun AsideGroup(model: DriveViewModel, state: DriveState, group: AsideFile.Group) {
    val alpine = Alpine.colors
    val scope = rememberCoroutineScope()
    val first = group.first
    val ids = group.files.map { it.id }.toSet()
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var deleting by remember(ids) { mutableStateOf<List<AsideFile>?>(null) }
    var placing by remember(ids) { mutableStateOf<List<AsideFile>?>(null) }
    fun run(words: String, failed: String, work: suspend () -> Unit) {
        busy = words; error = null
        scope.launch {
            try { work() } catch (failure: Exception) { failure.rethrowIfCancelled(); error = "$failed ${model.addLinks.say(failure)}" }
            busy = null
        }
    }
    val one = group.files.size == 1
    val reason = when (first.why) {
        AsideFile.Why.Damaged -> if (one) "It’s damaged." else "They’re damaged."
        AsideFile.Why.Unopened -> "This device can’t open ${if (one) "it" else "them"}."
        AsideFile.Why.Later -> "Update HushOS to add ${if (one) "this file" else "these files"}."
        AsideFile.Why.Folder -> "This folder can’t take ${if (one) "it" else "them"}."
        is AsideFile.Why.Seen -> {
            // A contact by the name this person keeps, anyone else by address.
            var pins by remember { mutableStateOf(emptyMap<String, String>()) }
            LaunchedEffect(Unit) { pins = model.contacts().orEmpty().associate { it.userId.lowercase() to it.displayName } }
            AddLinkWords.seen(first.by.filter { it.who.startsWith("person:") }.map { pins[it.who.removePrefix("person:").lowercase()] ?: it.email },
                linked = first.by.any { it.who.startsWith("link:") }, files = group.files.size)
        }
    }
    val top = model.addLinks.topFolder(first.at.workspaceId)
    val place = when (first.at.folderId) {
        state.rootId?.lowercase() -> "Files"
        else -> model.itemIn(first.at.workspaceId, first.at.folderId)?.name ?: "A folder"
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6).padding(top = AlpineSpace.S6)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
            Text(place, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false).semantics { heading() })
            model.families.familyNameOf(first.at.workspaceId)?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1) }
        }
        Text(reason, style = MaterialTheme.typography.bodyMedium)
        for (file in group.files) Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
            val said = file.file.said
            Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
                Text(said?.details?.name ?: TakingIn.NAMELESS, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                said?.let { SentLine(SentBy.typed(it.details.from), MaterialTheme.typography.bodyMedium, alpine.inkMuted) }
            }
            said?.let { Text(formatBytes(it.size), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S3)) }
        }
        error?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.danger) }
    }
    // Not to be changed from here now, or nothing to do from this phone: only said.
    if (first.why != AsideFile.Why.Unopened && top != null) {
        busy?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S3)) } ?: run {
            val seen = first.by.isNotEmpty()
            if (seen) SheetRow("Add here", Icons.Outlined.LibraryAdd, action = true) { val files = group.files; run("Adding", "Couldn’t add the files.") { model.addLinks.addAside(files) } }
            if (seen || first.why == AsideFile.Why.Folder) SheetRow("Choose another folder", Icons.AutoMirrored.Outlined.DriveFileMove, action = true) { placing = group.files }
            SheetRow("Delete", Icons.Outlined.Delete, danger = true) { deleting = group.files }
        }
    }
    deleting?.let { files ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete ${AddLinkWords.files(files.size)} forever?") },
            text = { Text("This can’t be undone.") },
            confirmButton = { TextButton(onClick = { deleting = null; run("Deleting", "Couldn’t delete the files.") { model.addLinks.deleteAside(files) } }) { Text("Delete forever", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
    placing?.let { files ->
        if (top != null) PlacePicker(model, state, "Add ${AddLinkWords.files(files.size)}", first.at, top, pick = { folder ->
            placing = null
            run("Adding", "Couldn’t add the files.") { model.addLinks.addAside(files, FolderAt(first.at.workspaceId, folder)) }
        }) { placing = null }
    }
}

/* One folder of one drive, from its top down. `from`: the folder they were for; nothing is asked to go there again. */
@Composable
private fun PlacePicker(model: DriveViewModel, state: DriveState, title: String, from: FolderAt, top: String, pick: (String) -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    var trail by retain { mutableStateOf<List<Opened>>(emptyList()) }
    val at = trail.lastOrNull()?.id ?: top
    val folder = model.itemIn(from.workspaceId, at)
    val name = if (at == state.rootId) "Files" else folder?.name ?: "Folder"
    val listed = state.folders[at]
    val missing = needsLoad(at, state.folders, state.loading, state.failedFolders)
    LaunchedEffect(at, missing) { if (missing) model.refresh(at) }
    val here = at.lowercase() == from.folderId
    val takes = at == state.rootId || folder?.let { FolderCapabilities.of(placeOf(model, state, it, inside = true)).add } == true
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().heightIn(min = 480.dp)) {
            Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S2, end = AlpineSpace.S4, bottom = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
                if (trail.isNotEmpty()) IconButton(onClick = { trail = trail.dropLast(1) }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Up one folder") }
                else IconButton(onClick = dismiss) { Icon(Icons.Outlined.Close, "Close") }
                Column {
                    Text(title, style = MaterialTheme.typography.titleLarge)
                    Text(name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Column(Modifier.weight(1f, fill = false).heightIn(max = 520.dp).verticalScroll(rememberScrollState())) {
                if (listed == null && at in state.failedFolders) Column(Modifier.padding(AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    Text("This folder couldn’t be opened", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    TextButton(onClick = { model.refresh(at) }) { Text("Try again") }
                } else if (listed == null) Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                else {
                    val folders = listed.filter { it.isFolder }.sortedWith(NameOrder.byName)
                    if (folders.isEmpty()) Text("No folders in here.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(AlpineSpace.S6))
                    for (one in folders) Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable { trail = trail + one }.padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { Mark(one, null) }
                        Text(one.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(start = AlpineSpace.S4))
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
                    }
                }
            }
            HorizontalDivider(color = alpine.divider)
            Button(enabled = !here && listed != null && takes, onClick = { pick(at) }, modifier = Modifier.fillMaxWidth().padding(AlpineSpace.S6).height(56.dp)) { Text(if (here) "Already here" else "Add here") }
        }
    }
}

// What a deletion takes with it.

/* What a deletion would take of what came through links: null until known. Asked once, and again on `again`. */
class AskedLoss internal constructor() {
    var loss by mutableStateOf<WaitingLoss?>(null); internal set
    internal var tries by mutableStateOf(0)
    /* The deletion may be pressed: what it takes is known. */
    val known: Boolean get() = loss is WaitingLoss.Known
    fun again() { tries++ }
}

@Composable
fun rememberLoss(asked: Any?, read: suspend () -> WaitingLoss): AskedLoss {
    val held = remember(asked) { AskedLoss() }
    LaunchedEffect(held, held.tries) { held.loss = null; held.loss = read() }
    return held
}

/* In a question that stays open: said once known, with another try. */
@Composable
fun LossLine(asked: AskedLoss, through: String, modifier: Modifier = Modifier) {
    val loss = asked.loss ?: return
    val words = loss.words(through) ?: return
    Column(modifier) {
        Text(words, color = if (loss == WaitingLoss.Failed) Alpine.colors.danger else androidx.compose.ui.graphics.Color.Unspecified)
        if (loss == WaitingLoss.Failed) TextButton(onClick = asked::again) { Text("Try again") }
    }
}

// A file that can run.

@Composable
fun RunQuestion(model: DriveViewModel) {
    val ask = model.addLinks.running ?: return
    AlertDialog(
        onDismissRequest = { model.addLinks.answerRun(ask, false) },
        title = { Text(ask.title) },
        text = { Text(ask.words) },
        confirmButton = { TextButton(onClick = { model.addLinks.answerRun(ask, true) }) { Text(ask.action, fontWeight = FontWeight.Medium) } },
        dismissButton = { TextButton(onClick = { model.addLinks.answerRun(ask, false) }) { Text("Cancel") } },
    )
}
