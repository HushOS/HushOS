package com.hushos.app.ui.sharing

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.drive.AddLinkSpace
import com.hushos.app.data.drive.AddLinkUndo
import com.hushos.app.data.drive.AddLinkView
import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.drive.LinkKdf
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.AddLinkChange
import com.hushos.app.data.vault.AddLinkChoices
import com.hushos.app.data.vault.FolderAddLinks
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.TitledAddLink
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.AlpineChip
import com.hushos.app.ui.FieldLabel
import com.hushos.app.ui.SensitiveClipboard
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.account.PasswordField
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.SheetRow
import com.hushos.app.ui.sensitiveClip
import com.hushos.app.ui.shareChooser
import com.hushos.tokens.AlpineRadius
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.coroutines.cancellation.CancellationException
import java.time.Instant
import java.time.temporal.ChronoUnit

/*
 * Links that let whoever has them add files to a folder and see nothing of it, as their maker makes and manages them
 * (docs/editable-links-design.md 7, 8 and 10): the share sheet's New link and its cards, changing one, turning one off with
 * what it brought, and those left in a folder this person may not share. Shown only where the server offers them.
 */

/* Whose links these are and who may act on them, in the words of the folder's family. */
internal class AddLinkPeople(private val model: DriveViewModel, private val state: DriveState, folder: Opened) {
    private val groupId = model.families.familyOf(folder)
    val manager: Boolean get() = groupId?.let(model.families::manages) == true

    private fun name(id: String) = groupId?.let { model.families.details[it] }?.members?.firstOrNull { it.userId.equals(id, ignoreCase = true) }?.name?.ifBlank { null } ?: "someone else"
    /* Another member's name on their live link; null on one's own. */
    fun maker(link: AddLinkView): String? = if (link.maker == null) name(link.madeById) else null
    /* "you" too, of one that is over; null outside a family. */
    fun makerEnded(id: String): String? = if (groupId == null) null else if (id.equals(state.user?.id, ignoreCase = true)) "you" else name(id)
    /* Its maker, and whoever manages the family. */
    fun mayEnd(link: AddLinkView): Boolean = link.maker != null || manager
    fun ended(links: FolderAddLinks): List<AddLinkWords.EndedRow> = AddLinkWords.endedRows(links.ended, nameOf = ::makerEnded)
}

/* What a question is about: a live link, or one that is over with its number in the list. */
internal data class AddLinkQuestion(val linkId: String, val live: TitledAddLink? = null, val number: Int? = null)

private val ENDS = listOf(7L to "7 days", 30L to "30 days", 365L to "A year")
private fun inDays(days: Long): Instant = Instant.now().plus(days, ChronoUnit.DAYS)

// Fields.

@Composable
private fun TitleField(title: String, onChange: (String) -> Unit) = OutlinedTextField(
    value = title, onValueChange = onChange, singleLine = true, label = { Text("Title (optional)") },
    supportingText = { Text("Shown to whoever opens the link.") },
    modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2),
)

/* Whose storage it takes: somebody's own files draw from their family's too, on its plan. */
private fun whoseStorage(model: DriveViewModel, state: DriveState, folder: Opened): String = when {
    model.families.isFamilyItem(folder) || state.allowance?.pool != null -> "the family’s"
    state.allowance == null -> "the"
    else -> "your"
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SpaceField(model: DriveViewModel, state: DriveState, folder: Opened, space: AddLinkSpace, onChange: (AddLinkSpace) -> Unit) {
    val alpine = Alpine.colors
    Choices("Space it may use") {
        for (amount in AddLinkSpace.AMOUNTS) AddLinkSpace.Choice.Gigabytes(amount).let { choice ->
            AlpineChip("$amount GB", selected = space.choice == choice, onClick = { onChange(space.copy(choice = choice)) })
        }
        AlpineChip("Custom", selected = space.choice == AddLinkSpace.Choice.Custom, onClick = { onChange(space.copy(choice = AddLinkSpace.Choice.Custom)) })
        AlpineChip("No limit", selected = space.choice == AddLinkSpace.Choice.None, onClick = { onChange(space.copy(choice = AddLinkSpace.Choice.None)) })
    }
    if (space.choice == AddLinkSpace.Choice.Custom) OutlinedTextField(
        value = space.typed, onValueChange = { onChange(space.copy(typed = it)) }, singleLine = true, label = { Text("Amount in GB") }, placeholder = { Text("0.1 or more") },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2),
    )
    if (space.choice == AddLinkSpace.Choice.None) Text("It can use ${whoseStorage(model, state, folder)} storage until that is nearly full.",
        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Choices(label: String, chips: @Composable () -> Unit) {
    FieldLabel(label, Modifier.padding(start = AlpineSpace.S6, end = AlpineSpace.S6, top = AlpineSpace.S4, bottom = AlpineSpace.S2))
    FlowRow(Modifier.padding(horizontal = AlpineSpace.S6), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) { chips() }
}

@Composable
private fun SheetHead(title: String, name: String, action: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S6, end = AlpineSpace.S4, bottom = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleLarge)
            Text(name, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        action()
    }
}

@Composable
private fun Failed(words: String?) {
    words?.let { Text(it, color = Alpine.colors.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S3)) }
}

/* Whoever holds a link can guess its password offline: the core refuses fewer than 8 characters. */
private fun tooShort(password: String) = password.isNotBlank() && LinkKdf.tooShort(password)
private val SHORT = "Use at least ${LinkKdf.MIN_PASSWORD} characters."

// New link.

/* What a new link is for, asked where a folder can have more than one kind. One to view is made by the sheet under it as ever (`view`). */
@Composable
internal fun NewLinkSheet(model: DriveViewModel, state: DriveState, folder: Opened, view: (password: String?, expiresAt: Instant?) -> Unit,
                          made: (AddLinkView, String) -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    var adds by retain { mutableStateOf(false) }
    var title by retain { mutableStateOf("") }
    var password by retain { mutableStateOf("") }
    // As chosen for each kind: one to view needs no end, one that writes has one.
    var viewEnds by retain { mutableStateOf<Long?>(null) }
    var addEnds by retain { mutableStateOf(30L) }
    // Settled as the field appears: storage read later doesn't move it.
    var space by retain { mutableStateOf<AddLinkSpace?>(null) }
    // Held outside the screen: turning the phone neither stops it nor lets a second one be made.
    val run = model.addLinks.making?.takeIf { it.folderId == folder.id }
    val making = run != null
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(run?.came) {
        val came = run?.came ?: return@LaunchedEffect
        model.addLinks.making = null
        came.onSuccess { (link, url) -> dismiss(); made(link, url) }.onFailure { failure -> error = if (failure is CancellationException) null else model.addLinks.say(failure) }
    }

    fun make() {
        error = null
        if (tooShort(password)) return
        val typed = password.ifBlank { null }
        if (!adds) { dismiss(); view(typed, viewEnds?.let(::inDays)); return }
        val bytes = space?.bytes ?: run { error = AddLinkSpace.NO_AMOUNT; return }
        model.addLinks.startMaking(folder, AddLinkChoices(title, typed, bytes.count, inDays(addEnds)))
    }

    Sheet(onDismissRequest = { if (!making) dismiss() }, full = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            SheetHead("New link", folder.name) { TextButton(enabled = !making && !tooShort(password), onClick = ::make) { Text(if (making) "Making…" else "Make link") } }
            for ((value, label) in listOf(false to "Can view", true to "Can add files")) Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected = adds == value, enabled = !making, role = Role.RadioButton) {
                    adds = value
                    if (value && space == null) space = AddLinkSpace.first(state.allowance?.quotaBytes, model.families.isFamilyItem(folder))
                }.padding(horizontal = AlpineSpace.S6),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = adds == value, onClick = null)
                Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = AlpineSpace.S3))
            }
            Text(if (adds) "Anyone with the link can add files. They can’t see what’s here." else "Anyone with the link can view what’s here.",
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
            if (adds) TitleField(title) { title = it }
            Choices("Ends") {
                if (!adds) AlpineChip("Never", selected = viewEnds == null, onClick = { viewEnds = null })
                for ((days, label) in ENDS) AlpineChip(label, selected = days == if (adds) addEnds else viewEnds, onClick = { if (adds) addEnds = days else viewEnds = days })
            }
            PasswordField(password, { password = it }, "Password (optional)", error = if (tooShort(password)) SHORT else null,
                modifier = Modifier.padding(horizontal = AlpineSpace.S6).padding(top = AlpineSpace.S4))
            space?.takeIf { adds }?.let { chosen -> SpaceField(model, state, folder, chosen) { space = it } }
            Failed(error)
        }
    }
}

// One of them.

/* The two lines that say which link it is. */
@Composable
internal fun AddLinkLines(entry: TitledAddLink, among: List<TitledAddLink>, by: String?, modifier: Modifier = Modifier) {
    val title = entry.title?.ifEmpty { null }
    Column(modifier) {
        Text(title ?: "Anyone with the link can add files", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
        Text(AddLinkWords.describe(entry.link, titled = title != null, by = by, apart = AddLinkWords.tellApart(entry, among)),
            style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted)
    }
}

/* One link as a card: what it brought, how it has been used, Copy link, and the rest in a menu. Another member's is only named. */
@Composable
internal fun AddLinkCard(model: DriveViewModel, state: DriveState, folder: Opened, entry: TitledAddLink, among: List<TitledAddLink>, url: String?, working: Boolean,
                         turnOff: () -> Unit, changed: suspend () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val people = AddLinkPeople(model, state, folder)
    val link = entry.link
    val own = link.maker != null
    var menu by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    var options by retain { mutableStateOf(false) }
    var qr by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(AlpineRadius.Card)
    Column(Modifier.fillMaxWidth().background(alpine.tint.copy(alpha = if (alpine.high) 1f else 0.4f).compositeOver(alpine.surface), shape).then(if (alpine.high) Modifier.border(1.dp, alpine.edge, shape) else Modifier).padding(AlpineSpace.S4)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Outlined.Link, null, tint = alpine.primary)
            AddLinkLines(entry, among, people.maker(link), Modifier.weight(1f).padding(horizontal = AlpineSpace.S3))
            if (working) Underway("Turning off") else if (people.mayEnd(link)) Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "More for this link") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    if (own) {
                        DropdownMenuItem(text = { Text("Change link") }, leadingIcon = { Icon(Icons.Outlined.Tune, null) }, onClick = { menu = false; options = true })
                        DropdownMenuItem(text = { Text("Show as QR code") }, leadingIcon = { Icon(Icons.Outlined.QrCode2, null) }, enabled = url != null, onClick = { menu = false; qr = true })
                        DropdownMenuItem(text = { Text("Send link") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Send, null) }, enabled = url != null, onClick = {
                            menu = false
                            // As a link to view is sent (LinkCard).
                            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url).apply { clipData = sensitiveClip("HushOS link", url!!) }
                            SensitiveClipboard.watch(context, url!!)
                            context.startActivity(shareChooser(context, send, folder.name))
                        })
                        HorizontalDivider(color = alpine.divider)
                    }
                    DropdownMenuItem(text = { Text("Turn off link", color = alpine.danger) }, leadingIcon = { Icon(Icons.Outlined.LinkOff, null, tint = alpine.danger) }, onClick = { menu = false; turnOff() })
                }
            }
        }
        if (own) Button(
            enabled = url != null && !working,
            onClick = {
                copyToClipboard(context, "HushOS link", url!!); copied = true
                model.notify("Link copied. Anyone with it can add files to “${folder.name}”${addsUntil(link)}.")
                scope.launch { delay(2000); copied = false }
            },
            colors = ButtonDefaults.buttonColors(containerColor = alpine.ink, contentColor = alpine.surface),
            modifier = Modifier.fillMaxWidth().padding(top = AlpineSpace.S3).height(48.dp),
        ) {
            Icon(if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy, null, modifier = Modifier.size(18.dp)); Spacer(Modifier.size(AlpineSpace.S2))
            Text(if (copied) "Copied" else "Copy link")
        }
    }
    if (options) AddLinkOptionsSheet(model, state, folder, entry, turnOff = { options = false; turnOff() }, changed = changed) { options = false }
    if (qr && url != null) QrDialog(url, folder.name, "Whoever scans it, or a saved copy, can add files to “${folder.name}”${if (link.hasPassword) " with the password" else ""} until the link ends.") { qr = false }
}

/* " until 22 Jan". */
internal fun addsUntil(link: AddLinkView): String = runCatching { " until " + AddLinkWords.day(Instant.parse(link.expiresAt)) }.getOrDefault("")

@Composable
internal fun Underway(words: String) = Text(words, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted, modifier = Modifier.padding(AlpineSpace.S2))

/* A link that is over, while something it did can still be undone. */
@Composable
internal fun EndedAddLinkRow(row: AddLinkWords.EndedRow, working: Boolean, undo: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Outlined.Link, null, tint = alpine.inkMuted)
        Column(Modifier.weight(1f).padding(horizontal = AlpineSpace.S3, vertical = 6.dp)) {
            Text(row.name, style = MaterialTheme.typography.bodyLarge)
            Text(row.line, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
        if (working) Underway("Undoing") else TextButton(onClick = undo) { Text("Undo") }
    }
}

// Changing one.

@Composable
private fun AddLinkOptionsSheet(model: DriveViewModel, state: DriveState, folder: Opened, opened: TitledAddLink, turnOff: () -> Unit, changed: suspend () -> Unit, dismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    // As it is now: read again after a refusal, with what was typed left as it is.
    var entry by retain { mutableStateOf(opened) }
    val link = entry.link
    // Null until something is typed or chosen.
    var typed by retain { mutableStateOf<String?>(null) }
    var password by retain { mutableStateOf("") }
    var removing by retain { mutableStateOf(false) }
    var ends by retain { mutableStateOf<Long?>(null) }
    var chosen by retain { mutableStateOf<AddLinkSpace?>(null) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val removes = removing && link.hasPassword
    val noAmount = chosen != null && chosen?.bytes == null
    fun change() = AddLinkChange(
        title = typed?.takeIf { it != entry.title.orEmpty() },
        password = if (removes) AddLinkChange.To(null) else password.ifBlank { null }?.let { AddLinkChange.To(it) },
        spaceLimit = chosen?.bytes?.takeIf { it.count != link.spaceLimit }?.let { AddLinkChange.To(it.count) },
        expiresAt = ends?.let(::inDays),
    )
    val short = !removes && tooShort(password)
    fun save() {
        error = null
        if (noAmount) { error = AddLinkSpace.NO_AMOUNT; return }
        val asked = change()
        saving = true
        scope.launch {
            try {
                model.addLinks.change(link, folder, asked)
                changed()
                model.notify("Link updated")
                dismiss()
            } catch (failure: Exception) {
                failure.rethrowIfCancelled()
                error = model.addLinks.say(failure)
                // Changed on another device since, it may be: the next try is held to what it is now.
                try { model.addLinks.linksOf(folder).links.firstOrNull { it.id == link.id }?.let { entry = it } } catch (again: Exception) { again.rethrowIfCancelled() }
            }
            saving = false
        }
    }

    Sheet(onDismissRequest = { if (!saving) dismiss() }, full = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            SheetHead("Change link", folder.name) {
                TextButton(enabled = !saving && !short && (!change().changesNothing || noAmount), onClick = ::save) { Text(if (saving) "Saving…" else "Save") }
            }
            TitleField(typed ?: entry.title.orEmpty()) { typed = it }
            Choices("Ends") {
                runCatching { AddLinkWords.day(Instant.parse(link.expiresAt)) }.getOrNull()?.let { AlpineChip(it, selected = ends == null, onClick = { ends = null }) }
                for ((days, label) in ENDS) AlpineChip(label, selected = ends == days, onClick = { ends = days })
            }
            PasswordField(password, { password = it }, "Password", error = if (short) SHORT else null, enabled = !removes,
                placeholder = if (link.hasPassword) "Keep the current password" else "None", modifier = Modifier.padding(horizontal = AlpineSpace.S6).padding(top = AlpineSpace.S4))
            if (link.hasPassword) Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).toggleable(value = removing, role = Role.Switch, onValueChange = { removing = it }).padding(horizontal = AlpineSpace.S6),
                verticalAlignment = Alignment.CenterVertically) {
                Text("Remove the password", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                Switch(checked = removing, onCheckedChange = null)
            }
            SpaceField(model, state, folder, chosen ?: AddLinkSpace.of(link.spaceLimit)) { chosen = it }
            Failed(error)
            HorizontalDivider(Modifier.padding(top = AlpineSpace.S4), color = Alpine.colors.divider)
            SheetRow("Turn off link", Icons.Outlined.LinkOff, danger = true, enabled = !saving, onClick = turnOff)
        }
    }
}

// Turning one off.

/*
 * "Turn off this link?", or "Undo what this link did?" for one that is over. What undoing does is counted as it is asked, and
 * until that is there it can't be pressed: files come in meanwhile. `off`: with what is to be undone, or null to turn it off
 * alone.
 */
@Composable
internal fun TurnOffAddLinkDialog(model: DriveViewModel, state: DriveState, folder: Opened, question: AddLinkQuestion, among: List<TitledAddLink>, off: (AddLinkUndo?) -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val people = AddLinkPeople(model, state, folder)
    val live = question.live
    var undo by remember(question) { mutableStateOf<AddLinkUndo?>(null) }
    var counted by remember(question) { mutableStateOf(false) }
    var error by remember(question) { mutableStateOf<String?>(null) }
    var tries by remember(question) { mutableStateOf(0) }
    LaunchedEffect(question, tries) {
        error = null
        try {
            undo = model.addLinks.linksOf(folder).undo.firstOrNull { it.linkId == question.linkId }
            counted = true
        } catch (failure: Exception) { failure.rethrowIfCancelled(); error = model.addLinks.say(failure) }
    }
    val words = listOfNotNull(
        live?.let { "Nobody can add files with ${AddLinkWords.which(it.title, people.maker(it.link), AddLinkWords.tellApart(it, among))} any more." },
        undo?.takeIf { live == null }?.let { AddLinkWords.ended(it, people.makerEnded(it.madeById)) }?.ifEmpty { null }?.let { AddLinkWords.capital(it) + "." },
        undo?.let(AddLinkWords::undo) ?: if (!counted) (if (error == null) "Checking what it brought." else null) else if (live == null) "Nothing is left to undo." else null,
    ).joinToString(" ")
    val end = { what: AddLinkUndo? -> dismiss(); off(what) }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(if (live != null) "Turn off this link?" else "Undo what ${question.number?.let { "link $it" } ?: "this link"} did?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                if (words.isNotEmpty()) Text(words)
                error?.let { Text(it, color = alpine.danger); TextButton(onClick = { tries++ }) { Text("Try again") } }
            }
        },
        // Three choices, one under the other, as Material stacks what doesn't fit beside.
        confirmButton = {
            Column(horizontalAlignment = Alignment.End) {
                if (live != null) TextButton(onClick = { end(null) }) { Text("Turn off link", color = alpine.danger) }
                if (undo != null || !counted) TextButton(enabled = undo != null, onClick = { undo?.let(end) }) {
                    Text(if (live != null) "Turn off and undo" else "Undo", color = if (undo == null) alpine.inkMuted else alpine.danger)
                }
                TextButton(onClick = dismiss) { Text("Cancel") }
            }
        },
    )
}

// Without a share sheet.

/*
 * The links of a folder in a family that doesn't let somebody share, or not now: there is no share sheet, and what their
 * links did can still be undone. It makes none and opens nothing to anybody. Everyone sees which there are, since anybody
 * with one adds files here (docs/editable-links-design.md 11); only a link's maker or a manager acts on it.
 */
@Composable
internal fun ManageAddLinksRow(model: DriveViewModel, state: DriveState, folder: Opened) {
    val scope = rememberCoroutineScope()
    var links by remember(folder.id) { mutableStateOf<FolderAddLinks?>(null) }
    var open by retain { mutableStateOf(false) }
    suspend fun load() {
        try { if (model.addLinks.offered()) links = model.addLinks.linksOf(folder) } catch (failure: Exception) { failure.rethrowIfCancelled() }
    }
    LaunchedEffect(folder.id) { load() }
    val shown = links ?: return
    if (!open && shown.links.isEmpty() && shown.ended.isEmpty()) return
    val people = AddLinkPeople(model, state, folder)
    val acts = shown.ended.isNotEmpty() || shown.links.any { people.mayEnd(it.link) }
    SheetRow(if (acts) "Manage links" else "See links", Icons.Outlined.Link, action = true) { open = true }
    if (!open) return
    var question by retain { mutableStateOf<AddLinkQuestion?>(null) }
    var working by remember { mutableStateOf<String?>(null) }
    val alpine = Alpine.colors
    Sheet(onDismissRequest = { open = false }) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            SheetHead("Links", folder.name)
            if (shown.links.isEmpty() && shown.ended.isEmpty()) Text("No links left.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6))
            for (entry in shown.links) Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Outlined.Link, null, tint = alpine.primary)
                AddLinkLines(entry, shown.links, people.maker(entry.link), Modifier.weight(1f).padding(horizontal = AlpineSpace.S3, vertical = 6.dp))
                if (working == entry.id) Underway("Turning off")
                else if (people.mayEnd(entry.link)) TextButton(onClick = { question = AddLinkQuestion(entry.id, live = entry) }) { Text("Turn off", color = alpine.danger) }
            }
            for (row in people.ended(shown)) EndedAddLinkRow(row, working = working == row.undo.linkId) { question = AddLinkQuestion(row.undo.linkId, number = row.number) }
        }
    }
    question?.let { asked ->
        TurnOffAddLinkDialog(model, state, folder, asked, shown.links, off = { undo ->
            working = asked.linkId
            scope.launch {
                model.addLinks.end(asked.linkId, folder, undo, ended = asked.live == null)
                load()
                if (working == asked.linkId) working = null
            }
        }) { question = null }
    }
}
