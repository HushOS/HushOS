package com.hushos.app.ui.photos

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.PeopleOutline
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.hushos.app.R
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Button
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.Frame
import com.hushos.app.ui.Meter
import com.hushos.app.ui.SecondButton
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.account.AccountPage
import com.hushos.app.ui.account.SettingsGroup
import com.hushos.app.ui.account.SettingsRow
import com.hushos.app.ui.account.settingsRow
import com.hushos.app.ui.drive.FolderMark
import com.hushos.app.ui.raised
import com.hushos.app.ui.readableWidth
import com.hushos.tokens.AlpineSpace

/*
 * Photo backup's screens (docs/photos-design.md 3): turning it on, and Settings › Photos, which says how it is doing.
 * They only draw what they are given (`BackupCard`, `BackupRows`) and hand every press back to `BackupPages`. The iPhone's are BackupViews.swift, with the same words.
 */

/* What it does, before anything is asked or counted. */
@Composable
internal fun BackupIntroScreen(onContinue: () -> Unit, onBack: () -> Unit) {
    AccountPage("Back up photos", onBack) {
        Box(Modifier.padding(vertical = AlpineSpace.S8).fillMaxWidth(), contentAlignment = Alignment.Center) {
            Picture(R.drawable.backup_lake, Modifier.offset(x = (-78).dp).rotate(-9f))
            Picture(R.drawable.backup_snow, Modifier.offset(x = 78.dp).rotate(9f))
            Picture(R.drawable.backup_tram)
        }
        Text("New photos and videos on this phone are saved to HushOS, encrypted.", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Normal,
            color = Alpine.colors.ink, textAlign = TextAlign.Center, modifier = Modifier.padding(start = AlpineSpace.S6, end = AlpineSpace.S6, bottom = AlpineSpace.S4).fillMaxWidth())
        Actions(BackupAction("Continue", onContinue))
    }
}

/* One drawn photo of the three: not this person's, whose photos HushOS can't see yet. */
@Composable
private fun Picture(id: Int, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(16.dp)
    Image(painterResource(id), null, modifier.size(150.dp, 176.dp).raised(shape).background(Color.White, shape).padding(5.dp).clip(RoundedCornerShape(11.dp)), contentScale = ContentScale.Crop)
}

/* The choices, with what it takes against the room there is. Backup begins at Turn on, and leaving here leaves it off. */
@Composable
internal fun BackupChoicesScreen(rows: BackupRows, size: BackupSize, press: BackupPresses, onTurnOn: () -> Unit, onPlan: () -> Unit, onBack: () -> Unit) {
    AccountPage("Back up photos", onBack) {
        Choices(rows, press, on = null)
        for (one in rows.consent) Text(one, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S8, end = AlpineSpace.S8, bottom = AlpineSpace.S2))
        SettingsGroup {
            for ((label, value, short) in size.lines()) SizeRow(label, value, short)
        }
        if (size.fits) Actions(BackupAction("Turn on", onTurnOn, enabled = size.known))
        else Actions(BackupAction("Turn on from today", onTurnOn), BackupAction("Storage and plan", onPlan))
    }
}

/* Settings › Photos: how backup is doing or what it waits for, then its settings. */
@Composable
internal fun BackupStatusScreen(card: BackupCard, rows: BackupRows, press: BackupPresses, actions: List<BackupAction>, onAnyway: (BackupWait) -> Unit = {}, onClose: () -> Unit = {}, onBack: () -> Unit) {
    AccountPage("Photos", onBack) {
        // What to do about it stands close under its card, and further from the settings below.
        StatusCard(card, if (actions.isEmpty()) AlpineSpace.S4 else 0.dp, press.onFolder, onAnyway, onClose)
        Actions(*actions.toTypedArray(), above = AlpineSpace.S3)
        Choices(if (card.whoKnown) rows else rows.copy(others = null), press, on = rows.on)
    }
}

/* Where new photos go. A press on a folder opens it; the one shown is taken with the button. */
@Composable
internal fun BackupFolderScreen(at: BackupFolders, onOpen: (BackupFolder) -> Unit, onNew: () -> Unit, onUse: () -> Unit, onBack: () -> Unit) {
    val alpine = Alpine.colors
    Scaffold(
        contentWindowInsets = WindowInsets(0), containerColor = alpine.ground,
        topBar = {
            DestinationBar(at.name ?: "Where", onBack = onBack, actions = {
                if (at.makes) IconButton(onClick = onNew) { Icon(Icons.Outlined.CreateNewFolder, "New folder") }
            })
        },
        bottomBar = {
            Column(Modifier.background(alpine.ground).navigationBarsPadding().readableWidth(Frame.Form).padding(AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                for (note in BackupWords.notes(at)) Text(note, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
                Button(onClick = onUse, enabled = at.usable, modifier = Modifier.padding(top = AlpineSpace.S2).fillMaxWidth().heightIn(min = 48.dp)) { Text("Use this folder") }
            }
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize().readableWidth(Frame.Form).verticalScroll(rememberScrollState()).padding(top = AlpineSpace.S2)) {
            if (!at.reading && at.groups.all { it.second.isEmpty() })
                Text("No folders in here.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(vertical = AlpineSpace.S8))
            for ((title, folders) in at.groups) if (folders.isNotEmpty()) SettingsGroup(title) { for (folder in folders) FolderLine(folder) { onOpen(folder) } }
        }
    }
}

@Composable
private fun FolderLine(folder: BackupFolder, onOpen: () -> Unit) {
    val alpine = Alpine.colors
    Row(
        Modifier.settingsRow(if (folder.takes) Modifier.clickable(onClick = onOpen) else Modifier).semantics(mergeDescendants = true) { if (folder.picked) selected = true },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp).alpha(if (folder.takes) 1f else 0.45f), contentAlignment = Alignment.Center) { FolderMark() }
        Column(Modifier.weight(1f).padding(horizontal = AlpineSpace.S4)) {
            Text(folder.name, style = MaterialTheme.typography.bodyLarge, color = if (folder.takes) alpine.ink else alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            folder.also?.let { Text("Also used by $it", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
        }
        when {
            !folder.takes -> Text("View only", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            // The row says that it is the one; the mark only shows it.
            folder.picked -> RadioButton(selected = true, onClick = null)
            else -> Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
        }
    }
}

/* Everyone who can open the folder new photos go to. */
@Composable
internal fun BackupWhoScreen(folder: String, people: List<BackupPerson>, onFolder: () -> Unit, onBack: () -> Unit) {
    AccountPage("Who can see them", onBack) {
        SettingsGroup(folder) { for (one in people) SettingsRow(one.name, one.can) }
        Actions(BackupAction("Choose another folder", onFolder), first = false)
    }
}

/* Asked once, when the older photos on this phone have been compared with HushOS. Put away, it waits on the status page. */
@Composable
internal fun BackupOlderSheet(count: Int, onAll: () -> Unit, onNew: () -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S4)) {
            Text(BackupWords.older(count), style = MaterialTheme.typography.titleLarge, color = alpine.ink, modifier = Modifier.semantics { heading() })
            Text("Some may be photos you deleted there.", style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted, modifier = Modifier.padding(top = AlpineSpace.S1, bottom = AlpineSpace.S4))
            Button(onClick = onAll, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Back up all") }
            SecondButton(onClick = onNew, modifier = Modifier.padding(top = AlpineSpace.S2).fillMaxWidth().heightIn(min = 48.dp)) { Text("Only new ones") }
        }
    }
}

/* The rows both pages share. `on` is null before backup was ever turned on: there is no switch for it then. */
@Composable
private fun Choices(rows: BackupRows, press: BackupPresses, on: Boolean?) = SettingsGroup {
    if (on != null) SwitchLine("Backup", on, press.onBackup)
    SettingsRow("What to back up", rows.what, onClick = press.onWhat)
    // Who can see them stands with the folder, always, until backup runs; then it has a row of its own while others can.
    SettingsRow("Where", rows.where, note = if (on == null) rows.who else null, onClick = press.onFolder)
    if (on == null) SettingsRow("Start from", if (rows.fromToday) "Today" else "All photos", onClick = press.onStart)
    else rows.others?.let { SettingsRow("Who can see them", it, onClick = press.onWho) }
    SwitchLine("Videos", rows.videos, press.onVideos)
    SwitchLine("Use mobile data", rows.mobileData, press.onMobileData)
}

@Composable
private fun StatusCard(card: BackupCard, below: Dp, onFolder: () -> Unit, onAnyway: (BackupWait) -> Unit, onClose: () -> Unit) {
    val alpine = Alpine.colors
    SettingsGroup(below = below) {
        // Merged, the close button would be read as part of the words.
        Row(Modifier.settingsRow().then(if (card.closes) Modifier else Modifier.semantics(mergeDescendants = true) {}), verticalAlignment = Alignment.CenterVertically) {
            Icon(card.mark.icon(), null, tint = if (card.mark == BackupMark.FULL) alpine.danger else alpine.primary)
            Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = AlpineSpace.S1, bottom = AlpineSpace.S1), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(card.title, style = MaterialTheme.typography.titleMedium, color = alpine.ink)
                card.line?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
                card.progress?.let { Meter(it, Modifier.padding(top = AlpineSpace.S2, bottom = AlpineSpace.S1)) }
            }
            if (card.closes) IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, "Close", tint = alpine.inkMuted) }
        }
        // The folder a question is about, with who can open it: pressed, another one can be chosen.
        card.folder?.let { (name, who) -> SettingsRow(name, note = who, onClick = onFolder) }
        for (reason in card.reasons) {
            SettingsRow(reason.words)
            reason.anyway?.let { which ->
                SecondButton(onClick = { onAnyway(which) }, modifier = Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, bottom = AlpineSpace.S3)) { Text("Back up anyway") }
            }
        }
    }
}

/* A size against the room for it. The row stays a fact, never a press; one that is too small says so in red. */
@Composable
private fun SizeRow(label: String, value: String, short: Boolean) {
    val alpine = Alpine.colors
    Row(Modifier.settingsRow().semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.weight(1f, fill = false).padding(end = AlpineSpace.S3))
        Text(value, style = MaterialTheme.typography.bodyLarge, color = if (short) alpine.danger else alpine.inkMuted, textAlign = TextAlign.End)
    }
}

@Composable
private fun SwitchLine(title: String, checked: Boolean, onChange: (Boolean) -> Unit) = Row(
    Modifier.settingsRow(Modifier.toggleable(value = checked, role = Role.Switch, onValueChange = onChange)), verticalAlignment = Alignment.CenterVertically,
) {
    Text(title, style = MaterialTheme.typography.bodyLarge, color = Alpine.colors.ink, modifier = Modifier.weight(1f).padding(end = AlpineSpace.S4))
    // The row takes the tap; the switch only shows the state.
    Switch(checked = checked, onCheckedChange = null)
}

/* What can be done about it, across the page: the first is the blue one, unless `first` is false. */
@Composable
private fun Actions(vararg actions: BackupAction, first: Boolean = true, above: Dp = AlpineSpace.S2) {
    if (actions.isEmpty()) return
    Column(Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, top = above, bottom = AlpineSpace.S6).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        actions.forEachIndexed { index, action ->
            val wide = Modifier.fillMaxWidth().heightIn(min = 48.dp)
            if (index == 0 && first && !action.quiet) Button(onClick = action.act, modifier = wide, enabled = action.enabled) { Text(action.label) }
            else SecondButton(onClick = action.act, modifier = wide) { Text(action.label) }
        }
    }
}

private fun BackupMark.icon(): ImageVector = when (this) {
    BackupMark.DONE -> Icons.Outlined.CloudDone
    BackupMark.SENDING -> Icons.Outlined.CloudUpload
    BackupMark.WAITING -> Icons.Outlined.Schedule
    BackupMark.PEOPLE -> Icons.Outlined.PeopleOutline
    BackupMark.TRASH -> Icons.Outlined.DeleteOutline
    BackupMark.PROBLEM, BackupMark.FULL -> Icons.Outlined.CloudOff
}
