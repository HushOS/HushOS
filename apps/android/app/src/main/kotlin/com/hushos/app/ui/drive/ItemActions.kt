package com.hushos.app.ui.drive

import com.hushos.app.ui.Button
import com.hushos.app.ui.sendFiles
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Transform
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.foundation.selection.selectable
import com.hushos.app.data.vault.mayReportSent
import com.hushos.app.data.vault.sentBy
import com.hushos.app.ui.AccessText
import com.hushos.app.data.transfers.UploadNames
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.NameField
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.FieldHeight
import com.hushos.app.ui.LocalInfo
import com.hushos.app.ui.Meter
import com.hushos.app.ui.PillField
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.TagDot
import com.hushos.app.ui.raised
import com.hushos.app.ui.shareChooser
import com.hushos.app.ui.sharing.ContactStep
import com.hushos.app.ui.sharing.ReportSheet
import com.hushos.app.ui.sharing.ShareSheet
import com.hushos.app.ui.sharing.UnverifiedMark
import com.hushos.app.ui.UnloadedState
import com.hushos.app.ui.sharing.WhoCanOpen
import com.hushos.app.ui.sharing.label
import com.hushos.app.ui.sharing.names
import com.hushos.app.ui.sharing.sharedAbove
import com.hushos.app.ui.sharing.whoCanOpen
import com.hushos.app.ui.sharing.whoCanOpenSentence
import com.hushos.app.ui.viewers.ConvertSheet
import com.hushos.app.ui.viewers.EditorWords
import com.hushos.app.ui.viewers.ConvertImagesSheet
import com.hushos.app.ui.viewers.ImagesPdfSheet
import com.hushos.app.ui.viewers.PdfPagesSheet
import com.hushos.core.folderSwatches
import com.hushos.core.folderColour
import com.hushos.core.swatchArgb
import com.hushos.core.toColour
import androidx.compose.runtime.retain.retain
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.DriveFileMove
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.DownloadForOffline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.LibraryAdd
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.RemoveCircleOutline
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.StopCircle
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hushos.app.data.drive.PhotoDetails
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.editor.EditRights
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.trust.writerName
import com.hushos.core.shownName
import com.hushos.app.data.trust.savedLineOf
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.vault.Vault
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.temporal.ChronoUnit

/* Which part of the item sheet opens first: the menu, or one action straight from the selection bar or Info. */
enum class ItemSheet { MENU, RENAME, MOVE, COLOUR, VERSIONS, TAGS, INFO, SHARE, SEND, REPORT, CONVERT, CONVERT_IMAGES, ONE_PDF, PDF_PAGES, EXTRACT, COMPRESS }

/* Hands a file that opens in HushOS to another app instead (Sheets, a code editor): the same words on both phones. */
const val OPEN_ELSEWHERE = "Open in another app"

/* Whether a tap opens the file in HushOS's own viewer or Markdown reader (a zip, which opens as its list, never leaves this way). */
fun opensHere(item: Opened): Boolean = com.hushos.app.ui.viewers.ViewerPages.kindOf(item) != null ||
    (!item.isFolder && com.hushos.app.data.editor.MarkdownDocument.handles(item.name, item.metadata.mime))

/* An image the image editor opens: by its name and type, at most 64 MiB (ImageEditing); its bytes decide once read. */
fun editsAsImage(item: Opened) = com.hushos.app.data.editor.ImageEditing.takes(item)

/* Whether Edit is offered for a picture: one the image editor takes, or a file with unsaved changes to its picture kept here. A text has its Edit already, which opens those first (`startEditing`). */
@Composable
fun editsPicture(model: DriveViewModel, state: DriveState, item: Opened): Boolean {
    val takes = editsAsImage(item)
    val kept by produceState(false, takes, item.id, item.node.workspaceId, item.node.currentVersion?.id, state.editingImage) {
        value = false
        value = !takes && !item.isFolder && !editsAsText(item) && model.holdsPicture(item)
    }
    return takes || kept
}

/* A file the text editor opens: text by its name and type, no larger than the editor takes (TextEditing). */
fun editsAsText(item: Opened) = com.hushos.app.data.editor.TextEditing.opens(item) && (item.size ?: 0L) <= com.hushos.app.data.editor.TextEditing.LIMIT

/*
 * The file of an open copy where Edit is offered over it, as its row is now, which is what the editor takes: for whoever may change the
 * file (its menu's rule), and only while the copy is the version the file has. Never an earlier version, or a file behind a link.
 */
fun editsReading(model: DriveViewModel, state: DriveState, reading: com.hushos.app.ui.viewers.Reading): Opened? {
    if (reading.older || reading.marked != null) return null
    val row = model.liveItem(reading.node ?: return null, reading.workspace ?: return null) ?: return null
    return row.takeIf { it.node.currentVersion != null && it.node.currentVersion.id == reading.file.version &&
        !com.hushos.app.data.vault.SavedHere.maybeBehind(it.node) && capabilitiesOf(model, state, it).editTools && editsAsText(it) }
}

/* The share an item of someone else's drive came through: the mount whose root is the item or a folder above it. */
fun receivedVia(model: DriveViewModel, state: DriveState, item: Opened): Vault.ShareMount? =
    // A parent is in its child's workspace: looked up there, never by id alone.
    EditRights.nearestMount(item, state.shares.orEmpty(), root = { it.root }) { it.node.parentId?.let { id -> model.itemIn(it.node.workspaceId, id) } }

/* The second line under an item's name in its sheet: who can open it, in the row's words, or who shared it. */
fun sheetLine(model: DriveViewModel, state: DriveState, item: Opened): String {
    receivedVia(model, state, item)?.let { mount ->
        return "${com.hushos.app.data.families.receivedFrom(mount.share)} · ${if (mount.share.role == "editor") "can edit" else "can view"}"
    }
    // Shared, here or through a folder above: everyone, as Info says it. The row's short form
    // ("Anyone with the link", "Same as folder") leaves out the people a link sits beside.
    val who = whoCanOpen(model, state, item)
        ?: return listOfNotNull(whenText(item.modifiedMillis), item.size?.let { formatBytes(it) }).joinToString(" · ")
    if (who == WhoCanOpen.OnlyYou || who is WhoCanOpen.Family) return who.label()
    return whoCanOpenSentence(model, state, item) ?: who.label()
}

/* The item at the head of a sheet: its mark, its name, and one line about it. */
@Composable
fun ItemHeader(model: DriveViewModel, state: DriveState, item: Opened, subtitle: String? = null, open: Boolean = false) {
    val alpine = Alpine.colors
    AskThumbnail(model, state, item)
    val thumbnail = state.thumbnails[thumbnailKey(item)]
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    val line = subtitle ?: sheetLine(model, state, item)
    Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S6, end = AlpineSpace.S6, bottom = AlpineSpace.S3), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(56.dp).background(if (bitmap == null) alpine.fill else Color.Transparent, RoundedCornerShape(14.dp)), contentAlignment = Alignment.Center) {
            Mark(item, bitmap, box = if (bitmap != null) 56.dp else 38.dp)
        }
        Column(Modifier.padding(start = AlpineSpace.S4)) {
            Text(item.name, style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Normal), maxLines = 2, overflow = TextOverflow.Ellipsis)
            // A sheet's header is a detail, not a list row: plain words, no link icon.
            if (line.isNotEmpty()) Text(line, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (model.marked(item, state)) Box(Modifier.padding(top = AlpineSpace.S1)) { UnverifiedMark(model, state, item) }
        }
    }
}

/* One row of a sheet: an icon and a label, red for the destructive one, blue (`action`) for one that opens something among content that doesn't. */
@Composable
fun SheetRow(label: String, icon: ImageVector, danger: Boolean = false, enabled: Boolean = true, action: Boolean = false, leading: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    val alpine = Alpine.colors
    val color = when { !enabled -> alpine.inkMuted; danger -> alpine.danger; action -> alpine.primary; else -> alpine.ink }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = enabled, onClick = onClick).padding(horizontal = AlpineSpace.S6),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (leading != null) Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) { leading() } else Icon(icon, null, tint = color)
        Text(label, style = MaterialTheme.typography.bodyLarge, color = color, modifier = Modifier.padding(start = AlpineSpace.S4))
    }
}

@Composable
internal fun SheetDivider() = HorizontalDivider(Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1), color = Alpine.colors.divider)

/*
 * The item sheet, from a row's ⋮ or a long press on a tile: the same items, in the same order and words, as
 * iOS and the web. Select first when `onSelect` is given (a tile has no other way in), then get it out (Share, Send a copy, Keep on this phone, or Save a
 * copy from someone else's folder), organise it (Rename, Move, Copy, Tags), learn
 * about it (Versions, Info), Report on others' items, and Move to Trash, last and red.
 */
@Composable
fun ItemActions(model: DriveViewModel, state: DriveState, item: Opened, open: ItemSheet = ItemSheet.MENU, onSelect: (() -> Unit)? = null,
                /* False where Move to Trash can't be sure to move this row (ViewerPages.trashTargets): it isn't offered. */
                trash: Boolean = true,
                /* How the viewer hands the file on screen to another app (a kept copy as it was kept); null: a list, which downloads it. */
                openElsewhere: (() -> Unit)? = null, dismiss: () -> Unit) {
    // Saved, so a fold, an unfold or a rotation keeps the sheet that was open (Rename, Share, Move), not the menu.
    var sheet by rememberSaveable { mutableStateOf(open) }
    val context = LocalContext.current
    // Everything this menu offers, for My files, a family folder or a share alike (docs/folder-capabilities.md).
    val can = capabilitiesOf(model, state, item)
    when (sheet) {
        ItemSheet.MENU -> Sheet(onDismissRequest = dismiss) { Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S4)) {
            ItemHeader(model, state, item)
            SheetDivider()
            // A folder whose items can't be copied or changed here takes no selection.
            if (can.selects) onSelect?.let { select ->
                SheetRow("Select", Icons.Outlined.CheckCircleOutline) { select(); dismiss() }
                SheetDivider()
            }
            if (can.share) SheetRow("Share", Icons.Outlined.PersonAdd) { sheet = ItemSheet.SHARE }
            if (can.open && !item.isFolder) SheetRow("Send a copy", Icons.AutoMirrored.Outlined.Send) { sheet = ItemSheet.SEND }
            // Only for a file a tap opens in HushOS: any other goes to another app with the tap.
            if (can.open && opensHere(item)) SheetRow(OPEN_ELSEWHERE, Icons.AutoMirrored.Outlined.OpenInNew) { openElsewhere?.invoke() ?: model.openInAnotherApp(item); dismiss() }
            // The phone copy: keep it, watch it come down (and stop it), or remove it. A folder keeps everything in it.
            if (can.keepOffline) run {
                val fetching = (state.queued + state.transfers).firstOrNull { it.kind == "keep" && it.node == item.id && !it.done }
                // A file that came with a kept folder goes with that folder, not on its own.
                val key = model.keepKey(item)
                val mine = state.offline.firstOrNull(key::names)
                val failure = if (item.isFolder) null else state.keepFailures.firstOrNull(key::failed)
                val keptWith = if (item.isFolder) null else state.keptFolders.firstOrNull { folder -> (failure != null && folder.key.brought(failure)) || (mine != null && folder.key.brought(mine)) }
                    ?: model.keptFolderOf(item, state)
                // A subfolder of a kept folder is kept with it, as its files are.
                val arrived = item.isFolder || mine != null
                when {
                    keptWith != null -> {
                        // The rest of the folder is kept; this one says why and can go again now.
                        if (failure != null) {
                            SheetRow("Couldn’t be kept: ${failure.reason}", Icons.Outlined.ErrorOutline, enabled = false) {}
                            SheetRow("Retry", Icons.Outlined.Refresh) { model.retryKept(keptWith); dismiss() }
                        } else if (arrived) SheetRow("Kept with “${keptWith.name}”", Icons.Outlined.Smartphone, enabled = false) {}
                        else SheetRow("Keeping with “${keptWith.name}”…", Icons.Outlined.DownloadForOffline, enabled = false) {}
                        SheetRow("Remove “${keptWith.name}” from this phone", Icons.Outlined.RemoveCircleOutline) {
                            model.forgetKeptFolder(keptWith); dismiss()
                        }
                    }
                    fetching != null -> {
                        SheetRow("Downloading… ${(fetching.fraction * 100).toInt()}%", Icons.Outlined.DownloadForOffline, enabled = false,
                            leading = { CircularProgressIndicator(progress = { fetching.fraction }, modifier = Modifier.size(22.dp), strokeWidth = 2.5.dp) }) {}
                        fetching.cancel?.let { cancel -> SheetRow("Stop downloading", Icons.Outlined.StopCircle) { cancel(); dismiss() } }
                    }
                    item.isFolder && state.keptFolders.any(key::names) -> SheetRow("Remove from this phone", Icons.Outlined.RemoveCircleOutline) {
                        model.setKeptDownloaded(item, false); dismiss()
                    }
                    mine != null -> SheetRow("Remove from this phone", Icons.Outlined.RemoveCircleOutline) {
                        // The file stays in HushOS, so this acts at once.
                        model.setKeptDownloaded(item, false); dismiss()
                    }
                    else -> SheetRow("Keep on this phone", Icons.Outlined.DownloadForOffline) { model.setKeptDownloaded(item, true); dismiss() }
                }
            }
            if (can.saveCopy) SheetRow("Save a copy to My files", Icons.Outlined.LibraryAdd) { model.saveCopy(listOf(item)); dismiss() }
            SheetDivider()
            // Text and code, and the file tools whose results land beside the source: for whoever may add there. Never a
            // file shared on its own: its folder can't be listed, and a save needs it.
            if (can.editTools) {
                if (editsAsText(item)) SheetRow(EditorWords.EDIT, Icons.Outlined.EditNote) { model.startEditing(item); dismiss() }
                // An image (JPEG, PNG, WebP, HEIC) on its current version, as text is.
                if (editsPicture(model, state, item)) SheetRow(EditorWords.EDIT, Icons.Outlined.Tune) { model.editImage(item); dismiss() }
                // Convert, then One PDF: a new file beside it.
                if (com.hushos.app.data.transfers.ImagesPdf.takes(item)) SheetRow("Convert", Icons.Outlined.Transform) { sheet = ItemSheet.CONVERT }
                // Edit pages: a new version or new files beside it.
                if (com.hushos.app.data.transfers.PdfPages.takes(item)) SheetRow("Edit pages", Icons.Outlined.Layers) { sheet = ItemSheet.PDF_PAGES }
                // Extract: a new folder beside it.
                if (com.hushos.app.data.transfers.Extract.takes(item)) SheetRow("Extract", Icons.Outlined.Unarchive) { sheet = ItemSheet.EXTRACT }
                // Compress: a zip beside it.
                if (com.hushos.app.data.transfers.Compress.takes(listOf(item))) SheetRow("Compress", Icons.Outlined.FolderZip) { sheet = ItemSheet.COMPRESS }
            }
            if (can.change) SheetRow("Rename", Icons.Outlined.Edit) { sheet = ItemSheet.RENAME }
            if (can.change) SheetRow("Move", Icons.AutoMirrored.Outlined.DriveFileMove) { sheet = ItemSheet.MOVE }
            if (can.copy) SheetRow("Copy", Icons.Outlined.ContentCopy) { model.copy(listOf(item)); dismiss() }
            if (can.tags) SheetRow("Tags", Icons.AutoMirrored.Outlined.Label) { sheet = ItemSheet.TAGS }
            if (can.change && item.isFolder) SheetRow("Colour", Icons.Outlined.Palette) { sheet = ItemSheet.COLOUR }
            SheetDivider()
            if (can.versions && !item.isFolder) SheetRow("Versions", Icons.Outlined.History) { sheet = ItemSheet.VERSIONS }
            if (can.info) SheetRow("Info", Icons.Outlined.Info) { sheet = ItemSheet.INFO }
            if (can.reports(item)) {
                SheetDivider()
                SheetRow("Report", Icons.Outlined.Flag) { sheet = ItemSheet.REPORT }
            }
            if (can.change && trash) {
                SheetDivider()
                SheetRow("Move to Trash", Icons.Outlined.Delete, danger = true) { model.trash(item); dismiss() }
            }
        } }
        ItemSheet.RENAME -> RenameDialog(model, state, item, dismiss)
        ItemSheet.MOVE -> MovePicker(model, state, listOf(item), dismiss)
        ItemSheet.COLOUR -> FolderColourDialog(listOf(item), onPick = { model.recolour(listOf(item), it); dismiss() }, onDismiss = dismiss)
        ItemSheet.VERSIONS -> VersionsSheet(model, state, item, dismiss)
        ItemSheet.TAGS -> ItemTagsSheet(model, state, listOf(item), dismiss)
        ItemSheet.SHARE -> ShareSheet(model, state, item, dismiss)
        ItemSheet.SEND -> SendCopy(model, state, listOf(item), dismiss)
        ItemSheet.CONVERT -> ConvertSheet(formatOrSize = { sheet = ItemSheet.CONVERT_IMAGES }, onePdf = { sheet = ItemSheet.ONE_PDF }, dismiss = dismiss)
        ItemSheet.CONVERT_IMAGES -> ConvertImagesSheet(model, listOf(item), dismiss)
        ItemSheet.ONE_PDF -> ImagesPdfSheet(model, state, listOf(item), dismiss)
        ItemSheet.PDF_PAGES -> PdfPagesSheet(model, state, listOf(item), dismiss)
        ItemSheet.EXTRACT -> com.hushos.app.ui.viewers.ExtractSheet(model, state, item, dismiss)
        ItemSheet.COMPRESS -> com.hushos.app.ui.viewers.CompressSheet(model, state, listOf(item), dismiss)
        // Main shows Info: beside the list when the window has room, otherwise as this same sheet.
        ItemSheet.INFO -> LocalInfo.current?.let { host -> LaunchedEffect(item.id) { host.open(item); dismiss() } }
            ?: InfoSheet(model, state, item, onShare = { sheet = ItemSheet.SHARE }, onTags = { sheet = ItemSheet.TAGS }, dismiss = dismiss)
        ItemSheet.REPORT -> ReportSheet(item, model.reportsGoTo(state), dismiss, from = if (item.mayReportSent) "Whoever sent it" else null) { category, reason, email -> model.report(item, category, reason, email) }
    }
}

/*
 * A folder's colour, as the web's dialog offers it: the plain folder colour every folder starts with, the eight
 * swatches, or a colour of its own typed as a hex. Choosing only marks the choice; Save writes one signed record
 * per folder (null for the plain colour).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FolderColourDialog(folders: List<Opened>, onPick: (String?) -> Unit, onDismiss: () -> Unit) {
    val alpine = Alpine.colors
    val swatches = remember { folderSwatches() }
    val first = folders.firstOrNull()?.let { folderColour(it.metadata.attributes) }
    // "" is the plain folder colour: a saveable stand-in for null.
    var choice by rememberSaveable { mutableStateOf(first.orEmpty()) }
    var hex by rememberSaveable { mutableStateOf(if (first != null && swatches.none { it.colour == first }) first else "") }
    val what = folders.singleOrNull()?.let { "“${it.name}”" } ?: "${folders.size} folders"
    val typedWrong = hex.isNotEmpty() && toColour(hex) == null
    @Composable
    fun Swatch(value: String, name: String, fill: Color, check: Color) =
        ColourSwatch(fill, check, name, selected = value == choice) { choice = value; hex = "" }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Colour for $what") },
        text = {
            Column {
                Text(
                    if (folders.size == 1) "People who can open this folder see the colour too." else "People who can open these folders see the colour too.",
                    modifier = Modifier.padding(bottom = 16.dp),
                )
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Swatch("", "Default", alpine.folderFront, alpine.folderBack)
                    for (swatch in swatches) Color(swatchArgb(swatch.colour).toInt()).let { fill -> Swatch(swatch.colour, swatch.name, fill, inkOn(fill)) }
                }
                OutlinedTextField(
                    value = hex, onValueChange = { typed -> hex = typed.trim(); toColour(hex)?.let { choice = it } },
                    singleLine = true, label = { Text("Custom colour") }, placeholder = { Text("#7c5cbf") },
                    isError = typedWrong, supportingText = if (typedWrong) ({ Text("Enter a colour like #7c5cbf.") }) else null,
                    leadingIcon = if (choice.startsWith("#") && swatches.none { it.colour == choice }) {
                        { Box(Modifier.size(18.dp).background(Color(swatchArgb(choice).toInt()), CircleShape)) }
                    } else null,
                    modifier = Modifier.padding(top = 16.dp).fillMaxWidth(),
                )
            }
        },
        // A custom colour half typed is not saved as the last one that was whole.
        confirmButton = { TextButton(enabled = !typedWrong, onClick = { onPick(choice.ifEmpty { null }) }) { Text("Save") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/* Rename: one field, the same clash message as iOS and the web. */
@Composable
fun RenameDialog(model: DriveViewModel, state: DriveState, item: Opened, dismiss: () -> Unit) {
    // Names stay in memory: saved state is written outside the app.
    var name by retain { mutableStateOf(item.name) }
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    val clean = name.trim()
    val siblings = item.node.parentId?.let { state.folders[it] }.orEmpty()
    val taken = clean != item.name && siblings.any { it.id != item.id && UploadNames.key(it.name) == UploadNames.key(clean) }
    val error = when { clean.isEmpty() -> "Enter a name."; taken -> "“$clean” is already in this folder. Try another name."; else -> null }
    val save = {
        // The dialog goes with the keyboard: left up, it covers the list the new name lands in.
        keyboard?.hide(); if (clean != item.name) model.rename(item, clean); dismiss()
    }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Rename") },
        text = {
            NameField(name, { name = it }, error, canSave = error == null, onSave = save, isFile = !item.isFolder)
        },
        confirmButton = { TextButton(enabled = error == null, onClick = save) { Text("Rename") } },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/* A place the picker can move into: this account's folders, its family's, and the share the items are in. */
private data class Place(val id: String?, val name: String, val workspaceId: String?)

/*
 * Move: a full sheet that walks folders from the top, with a trail back up. All places
 * lists Files and the family folders this account can write in: a move between them is
 * one server step per file (Vault.moveAcross). A folder someone shared is offered only to
 * items already in it, and items in a share never leave it: across drives the server
 * moves nothing into or out of a share, so Copy is the route there (the web's Move dialog).
 * Moving somewhere others can open says first who will be able to open it there.
 * `asked`: the rows it was opened for, whatever the list behind it shows since.
 */
@Composable
fun MovePicker(model: DriveViewModel, state: DriveState, asked: List<Opened>, dismiss: () -> Unit) =
    WhileLeft(standing(asked, model::isGone) { model.itemIn(it.node.workspaceId, it.id) }, dismiss) { items -> MovePickerSheet(model, state, items, dismiss) }

/* A sheet over rows picked when it was opened: drawn with those that are left (`standing`), and closed once none is. */
@Composable
internal fun WhileLeft(items: List<Opened>, dismiss: () -> Unit, sheet: @Composable (List<Opened>) -> Unit) {
    if (items.isEmpty()) LaunchedEffect(Unit) { dismiss() } else sheet(items)
}

@Composable
private fun MovePickerSheet(model: DriveViewModel, state: DriveState, items: List<Opened>, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val first = items.first()
    val excluded = items.map { it.id }.toSet()
    val source = first.node.workspaceId
    // From the state, which keeps it when the server refuses the drive: the rows are gone then.
    val own = state.ownWorkspace
    // One's own files or a family folder: the places a move may cross between (the vault decides again when the own drive
    // isn't known yet).
    fun ownPlace(workspaceId: String) = own == null || workspaceId.equals(own, ignoreCase = true) || model.families.isFamilyWorkspace(workspaceId)
    val inShare = !ownPlace(source)
    val files = Place(state.rootId, "Files", own)
    // A family folder's items start at their family folder's top, a share's at the share's.
    val familyTop = first.takeIf { model.families.isFamilyItem(it) }?.let { model.families.topFolder(it.node.workspaceId) }
    // The share the items are in: the mount whose top folder is above them (two shares of one person's drive are two places).
    val itemsMount = if (inShare) receivedVia(model, state, first) else null
    val shareTop = itemsMount?.root
    // null: the top, where the places sit side by side.
    var trail by retain {
        mutableStateOf(listOf((familyTop ?: shareTop)?.let { Place(it.id, it.name, it.node.workspaceId) } ?: files))
    }
    val here = trail.lastOrNull()
    val folderId = here?.id
    LaunchedEffect(Unit) { if (state.shares == null) model.refreshShares() }
    // The shares loaded after the sheet opened: a share's items start in their share, not in Files they can't move to.
    LaunchedEffect(shareTop?.id) { if (shareTop != null && trail == listOf(files)) trail = listOf(Place(shareTop.id, shareTop.name, shareTop.node.workspaceId)) }
    // As Files' screen: asked for whenever it has no rows and nobody is reading them. One that couldn't be opened isn't, so once
    // the drive is served again it comes back one way only (DriveViewModel.loadAgain).
    val missing = needsLoad(folderId, state.folders, state.loading, state.failedFolders)
    LaunchedEffect(folderId, missing) { if (missing && folderId != null) model.refresh(folderId) }
    // A place takes the items when its capabilities let them in: files where it takes uploads, folders where it takes new
    // folders (a family folder waiting on a key change takes no new folder).
    fun takes(place: FolderPlace) = FolderCapabilities.of(place).let { if (items.any { it.isFolder }) it.newFolder else it.add }
    val families = if (inShare) emptyList() else model.families.writableTops().filter { (top, _) ->
        top.node.workspaceId.equals(source, ignoreCase = true) ||
            takes(FolderPlace.Family(writable = true, waiting = model.families.waiting(top)))
    }
    val editable = state.shares.orEmpty().filter { takes(FolderPlace.Shared(it.share.role == "editor")) && it.root?.isFolder == true && itemsMount != null && it.root.id == itemsMount.root?.id }
    val placeCount = (if (inShare) 0 else 1) + families.size + editable.size
    val folders = if (here == null) emptyList() else (folderId?.let { state.folders[it] }?.filter { it.isFolder && it.id !in excluded } ?: emptyList())
    val already = folderId != null && items.all { it.node.parentId == folderId }
    // The folder shown couldn't be loaded: nothing is moved into it until it is.
    val waits = state.unloaded && here?.workspaceId.equals(own, ignoreCase = true)
    val notLoaded = folderId != null && !state.folders.containsKey(folderId) && (waits || folderId in state.failedFolders)
    val destination = here?.workspaceId
    val across = destination != null && !destination.equals(source, ignoreCase = true)
    // Into or out of someone's share nothing moves across drives.
    val refused = across && (inShare || destination?.let { !ownPlace(it) } == true)
    // The folder shown itself, not only the top it was reached from.
    val target = folderId?.let { id -> if (destination != null) model.itemIn(destination, id) else model.item(id) }
    val taken = target == null || takesMoved(placeOf(model, state, target, inside = true), across, items.any { it.isFolder })
    // Who will be able to open it there: this account's people on a shared folder of its own, or the one who shared it.
    val note = folderId?.let { id ->
        val access = state.access
        val target = model.item(id)
        val received = target?.let { receivedVia(model, state, it) }
        val family = destination?.takeIf { across }?.let { model.families.familyNameOf(it) }
        when {
            family != null -> "Everyone in $family will be able to open ${if (items.size == 1) "it" else "them"} there."
            received != null -> "${received.share.granterName.ifEmpty { received.share.granterEmail }} and people they share it with can open it there."
            target != null && access != null -> sharedAbove(model, access, target, self = true)?.second
                ?.takeIf { who -> items.none { access[it.id]?.shared == true } }
                ?.let { who -> names(who.people.map { it.first } + if (who.links > 0) listOf("anyone with the link") else emptyList()).replaceFirstChar { it.uppercase() } + " will be able to open it there." }
            else -> null
        }
    }
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().heightIn(min = 480.dp)) {
            Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S2, end = AlpineSpace.S4, bottom = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
                if (trail.size > 1 || here == null) IconButton(onClick = { trail = if (here == null) trail else trail.dropLast(1).ifEmpty { listOf() } }) {
                    Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Up one folder")
                } else IconButton(onClick = dismiss) { Icon(Icons.Outlined.Close, "Close") }
                Column {
                    Text("Move to", style = MaterialTheme.typography.titleLarge)
                    Text(if (items.size == 1) first.name else "${items.size} items", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            // Where you are, as a trail of places to go back to.
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
                if (placeCount > 1) {
                    TrailChip("All places", current = here == null) { trail = emptyList() }
                    Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.size(16.dp))
                }
                trail.forEachIndexed { index, place ->
                    if (index > 0) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.size(16.dp))
                    TrailChip(place.name, current = index == trail.lastIndex) { trail = trail.take(index + 1) }
                }
            }
            Column(Modifier.weight(1f, fill = false).heightIn(max = 520.dp).verticalScroll(rememberScrollState())) {
                if (here == null) {
                    if (!inShare) PlaceRow("Files", "Your own files") { trail = listOf(files) }
                    for ((top, family) in families) {
                        PlaceRow(top.name, family) { trail = listOf(Place(top.id, top.name, top.node.workspaceId)) }
                    }
                    for (mount in editable) {
                        val root = mount.root ?: continue
                        PlaceRow(root.name, "From ${mount.share.granterName.ifEmpty { mount.share.granterEmail }.split(' ').first()} · can edit") {
                            trail = listOf(Place(root.id, root.name, root.node.workspaceId))
                        }
                    }
                } else if (waits && !state.folders.containsKey(here.id)) {
                    UnloadedState(Modifier.padding(vertical = AlpineSpace.S6), again = model::loadAgain)
                } else if (notLoaded && folderId != null) {
                    EmptyState("This folder couldn’t be opened", modifier = Modifier.padding(vertical = AlpineSpace.S6)) {
                        Button(onClick = { model.refresh(folderId) }) { Text("Try again") }
                    }
                } else if (folderId != null && !state.folders.containsKey(folderId)) {
                    Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                } else if (folders.isEmpty()) {
                    Text("No folders in here.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 40.dp))
                } else for (folder in folders) {
                    PlaceRow(folder.name, whoCanOpen(model, state, folder)?.takeIf { it is WhoCanOpen.People || it == WhoCanOpen.AnyoneWithLink }?.label(), mark = folder) { trail = trail + Place(folder.id, folder.name, folder.node.workspaceId) }
                }
            }
            HorizontalDivider(color = alpine.divider)
            Column(Modifier.fillMaxWidth().padding(AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                if (refused) Text(com.hushos.app.data.vault.SHARE_MOVE_REFUSED, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
                else if (note != null && !already) Text(note, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
                // What a move to another drive leaves behind, said before it starts (the web's Move dialog).
                if (across && !refused) Text("Only the current version of each file moves. Earlier versions are deleted.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                    textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
                Button(
                    enabled = folderId != null && !already && !refused && taken && !notLoaded,
                    // Asked again as it is pressed: what went since isn't moved, nor what may no longer be changed here.
                    onClick = {
                        val moving = standing(items, model::isGone) { model.itemIn(it.node.workspaceId, it.id) }.filter { capabilitiesOf(model, state, it).change }
                        if (moving.isNotEmpty()) folderId?.let { model.moveAll(moving, it, here.name) }
                        dismiss()
                    },
                    modifier = Modifier.fillMaxWidth().height(56.dp),
                ) { Text(if (already) "Already here" else "Move here") }
            }
        }
    }
}

@Composable
private fun TrailChip(label: String, current: Boolean, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Text(
        label, style = MaterialTheme.typography.bodyMedium, fontWeight = if (current) FontWeight.Medium else null,
        color = if (current) alpine.onTint else alpine.primary, maxLines = 1,
        modifier = Modifier.clip(CircleShape).background(if (current) alpine.tint else Color.Transparent).clickable(onClick = onClick).padding(horizontal = AlpineSpace.S2, vertical = AlpineSpace.S1),
    )
}

@Composable
private fun PlaceRow(name: String, detail: String?, mark: Opened? = null, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = onClick).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { FolderMark() }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp)) {
            Text(name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            detail?.let { AccessText(it, linked = it == WhoCanOpen.AnyoneWithLink.label()) }
        }
        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
    }
}

/*
 * Send a copy: the files are made ready on this phone (saying once, while it
 * prepares, that whoever gets them can open them without HushOS), then the
 * system share sheet takes them. Several files go out together.
 */
@Composable
fun SendCopy(model: DriveViewModel, state: DriveState, items: List<Opened>, dismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var failed by remember { mutableStateOf<Opened?>(null) }
    var attempt by remember { mutableStateOf(0) }
    var job by remember { mutableStateOf<Job?>(null) }
    var done by remember { mutableStateOf(0) }
    // Those ready so far: tried again, it goes on with the one that failed. What isn't on its way once this closes goes.
    val ready = remember { ArrayList<Fetched>() }
    DisposableEffect(Unit) { onDispose { for (copy in ready) copy.close() } }
    LaunchedEffect(attempt) {
        failed = null
        done = ready.size
        job = scope.launch {
            // One that came through a link and can run is asked about before any is fetched.
            if (!model.addLinks.mayLeave(items.map { it.leaving() }, com.hushos.app.ui.sharing.RunAsk.Way.SEND)) { dismiss(); return@launch }
            for (item in items.drop(ready.size)) {
                // Asked about again where it is another by now.
                var stays = false
                val copy = model.downloadOpened(item, quiet = true, way = com.hushos.app.ui.sharing.RunAsk.Way.SEND) { stays = true }
                    ?: run { if (stays) dismiss() else failed = item; return@launch }
                if (!isActive) return@launch copy.close()
                ready.add(copy)
                done++
            }
            // As the rows the copies were made from: a file replaced meanwhile is sent as the type and name it is now.
            sendFiles(context, ready.map { it.uri to it.file }, model)
            dismiss()
        }
    }
    failed?.let { item ->
        AlertDialog(
            onDismissRequest = dismiss,
            title = { Text("Couldn’t prepare “${item.name}”") },
            text = { Text("Check your connection and try again.") },
            confirmButton = { TextButton(onClick = { attempt++ }) { Text("Try again") } },
            dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
        )
        return
    }
    val partial = items.getOrNull(done)?.let { state.opening[it.id] } ?: 0f
    val fraction = (done + partial) / items.size
    AlertDialog(
        onDismissRequest = {},
        title = { Text("Preparing a copy…") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
                Text(if (items.size == 1) "Whoever gets it can open it without HushOS." else "Whoever gets them can open them without HushOS.")
                Meter(fraction)
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = { job?.cancel(); dismiss() }) { Text("Cancel") } },
    )
}

/*
 * Versions: the current one and the earlier ones, for as long as the server keeps them.
 * An earlier version can be previewed, restored, sent, or deleted (which asks).
 */
@Composable
fun VersionsSheet(model: DriveViewModel, state: DriveState, item: Opened, close: () -> Unit) {
    val alpine = Alpine.colors
    val dismiss = { model.closeVersions(); close() }
    val place = state.versions?.takeIf { it.of(item) }
    val sizes = place?.shown?.sizes.orEmpty()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var menu by retain { mutableStateOf<VersionListView?>(null) }
    var deleting by retain { mutableStateOf<VersionListView?>(null) }
    var restoring by remember { mutableStateOf<String?>(null) }
    var sending by retain { mutableStateOf<VersionListView?>(null) }
    var reload by remember { mutableStateOf(0) }
    val current = model.itemIn(item.node.workspaceId, item.id) ?: item
    // Restore and Delete change the file: only where it may be changed here (a read-only family folder lists and sends).
    val changes = capabilitiesOf(model, state, item).change
    // Once for each row of the file there is, whatever changed in it: also a key with no new epoch, or its name. And when whom this person trusts couldn't be had and now can.
    // The old list stays until the new one is read: a file always has a version. Sizes are sealed in each version, opened for its own.
    val live = model.itemIn(item.node.workspaceId, item.id) ?: place?.seen ?: item
    LaunchedEffect(item.node.workspaceId) { model.refreshVersionTime(item.node.workspaceId) }
    // How long they stay: thirty days on a server that keeps none longer, else as this file's drive has it, and nothing until that is known.
    val kept = when (state.keepsVersions) {
        null -> null
        false -> "Older versions stay here for 30 days."
        true -> state.versionTimes[item.node.workspaceId]?.time?.words()
    }
    LaunchedEffect(item.id, live.node, state.trust is com.hushos.app.data.trust.TrustState.Failed, reload) {
        model.versions(current)
    }
    // Apart from the list, which may not be had again: what it carries never outlasts what that rests on.
    val marks = com.hushos.app.ui.sharing.versionMarks(model, state, item)
    val markOf: (VersionListView) -> (@Composable () -> Unit)? = { v -> marks.of(v)?.let { mark -> { com.hushos.app.ui.sharing.VersionMarkLabel(model, place?.shown?.item ?: item, mark, again = { reload++ }) } } }
    val when_ = { v: VersionListView -> runCatching { whenText(Instant.parse(v.createdAt).toEpochMilli()) }.getOrNull() ?: v.createdAt }
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().heightIn(min = 400.dp).verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S2, end = AlpineSpace.S4, bottom = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = dismiss) { Icon(Icons.Outlined.Close, "Close") }
                Column {
                    Text("Versions", style = MaterialTheme.typography.titleLarge)
                    Text(item.name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            val list = place?.shown?.versions ?: if (place?.waiting == false) emptyList() else null
            if (list == null) { Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }; return@Column }
            Subheader("Current version")
            list.filter { it.current }.forEach { v -> VersionRow(item, when_(v), sizes[v.id]?.let { formatBytes(it) }, mark = markOf(v)) }
            val earlier = list.filter { !it.current }
            Subheader(if (earlier.size > 1) "Earlier versions" else "Earlier version")
            if (earlier.isEmpty() && kept != null) Text(kept,
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S3))
            for (v in earlier) {
                val stays = if (state.keepsVersions == true) v.stays?.goes() else if (state.keepsVersions == null) null else v.supersededAt?.let { runCatching { 30 - ChronoUnit.DAYS.between(Instant.parse(it), Instant.now()) }.getOrNull() }?.coerceAtLeast(0)?.let { if (it == 1L) "deleted in 1 day" else "deleted in $it days" }
                val detail = when {
                    restoring == v.id -> "Restoring…"
                    v.status != "ready" -> "Not ready yet"
                    else -> listOfNotNull(sizes[v.id]?.let { formatBytes(it) }, stays).joinToString(" · ")
                }
                VersionRow(item, when_(v), detail, faded = true, mark = markOf(v), onClick = if (v.status == "ready" && restoring == null) ({ menu = v }) else null) {
                    if (restoring == v.id) CircularProgressIndicator(Modifier.padding(end = 12.dp).size(24.dp), strokeWidth = 2.5.dp)
                    else if (v.status == "ready") Box {
                        IconButton(onClick = { menu = v }) { Icon(Icons.Outlined.MoreVert, "More for the earlier version") }
                        DropdownMenu(expanded = menu?.id == v.id, onDismissRequest = { menu = null }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                            DropdownMenuItem(text = { Text("Preview") }, leadingIcon = { Icon(Icons.Outlined.Visibility, null) }, onClick = {
                                menu = null
                                scope.launch { model.open(context, current, v) }
                            })
                            if (changes) DropdownMenuItem(text = { Text("Restore") }, leadingIcon = { Icon(Icons.Outlined.Restore, null) }, onClick = {
                                menu = null; restoring = v.id
                                scope.launch {
                                    val ok = model.restoreVersionNow(v, current)
                                    restoring = null
                                    if (ok) { model.notify("Earlier version restored."); reload++ }
                                }
                            })
                            DropdownMenuItem(text = { Text("Send a copy") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Send, null) }, onClick = { menu = null; sending = v })
                            if (changes && v.mayDelete) DropdownMenuItem(text = { Text("Delete earlier version", color = alpine.danger) }, leadingIcon = { Icon(Icons.Outlined.Delete, null, tint = alpine.danger) }, onClick = { menu = null; deleting = v })
                        }
                    }
                }
            }
            if (earlier.isNotEmpty() && kept != null) Text(kept, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                modifier = Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, top = AlpineSpace.S4))
        }
    }
    deleting?.let { v ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete the earlier version?") },
            text = { Text("It’s deleted for good.") },
            confirmButton = { TextButton(onClick = {
                deleting = null
                scope.launch { if (model.discardVersion(current, v)) { model.notify("Earlier version deleted"); reload++ } }
            }) { Text("Delete version", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
    sending?.let { v ->
        LaunchedEffect(v.id) {
            if (model.addLinks.mayLeave(listOf(current.leaving(v.id)), com.hushos.app.ui.sharing.RunAsk.Way.SEND)) model.downloadOpened(current, v)?.use { sendFiles(context, listOf(it.uri to it.file), model) }
            sending = null
        }
    }
}

@Composable
private fun VersionRow(item: Opened, title: String, detail: String?, faded: Boolean = false, mark: (@Composable () -> Unit)? = null, onClick: (() -> Unit)? = null, trailing: (@Composable () -> Unit)? = null) {
    val alpine = Alpine.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(start = AlpineSpace.S4),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp).alpha(if (faded) 0.7f else 1f), contentAlignment = Alignment.Center) { Mark(item, null) }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp, end = AlpineSpace.S4)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            detail?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
            mark?.let { Box(Modifier.padding(top = 2.dp)) { it() } }
        }
        trailing?.invoke()
    }
}

/* Info: what it is, and who can open it and its tags as ways in, not dead text. */
@Composable
fun InfoSheet(model: DriveViewModel, state: DriveState, item: Opened, onShare: () -> Unit, onTags: () -> Unit, dismiss: () -> Unit) {
    Sheet(onDismissRequest = dismiss, full = true) { InfoBody(model, state, item, onShare, onTags) }
}

/*
 * Info beside the list, on a window with room for two panes (DESIGN.md's details panel): the
 * sheet's contents under a title and Close, on a surface card that keeps clear of the status bar.
 */
@Composable
fun InfoPane(model: DriveViewModel, state: DriveState, item: Opened, onShare: () -> Unit, onTags: () -> Unit, onClose: () -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(com.hushos.tokens.AlpineRadius.Card)
    Column(
        Modifier.fillMaxSize()
            .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Top + WindowInsetsSides.End))
            .padding(top = AlpineSpace.S2, end = AlpineSpace.S3, bottom = AlpineSpace.S3)
            .then(if (alpine.high) Modifier.border(1.dp, alpine.divider, shape) else Modifier.raised(shape))
            .background(alpine.surface, shape).clip(shape),
    ) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = AlpineSpace.S4, end = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
            Text("Info", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f).semantics { heading() })
            IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, "Close Info") }
        }
        // Rows paint themselves in Material's surface: the card's own colour here, as inside a sheet.
        MaterialTheme(colorScheme = MaterialTheme.colorScheme.copy(surface = alpine.surface)) { InfoBody(model, state, item, onShare, onTags) }
    }
}

/* What Info says, in the sheet and in the pane alike. */
@Composable
private fun InfoBody(model: DriveViewModel, state: DriveState, item: Opened, onShare: () -> Unit, onTags: () -> Unit) {
    val alpine = Alpine.colors
    AskThumbnail(model, state, item)
    // Read here: the line goes when Info does.
    androidx.compose.runtime.DisposableEffect(item.node.workspaceId, item.id) { onDispose { model.sawRestored(item) } }
    val thumbnail = state.thumbnails[thumbnailKey(item)]
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    val can = capabilitiesOf(model, state, item)
    val familyName = model.families.familyOf(item)?.let { model.families.name(it) }
    LaunchedEffect(item.node) { if (familyName != null) model.families.judge(listOf(item)) }
    val familyVerdict = model.families.verdict(item)
    val created = whenText(item.node.createdMillis)
    val folder = item.node.parentId?.let { parent -> if (parent == state.rootId) "Files" else model.itemIn(item.node.workspaceId, parent)?.name }
    // Its photo's details, in Info's place once their row is pressed: nothing of the file is read before that.
    var photo by remember(item.node.workspaceId, item.id, item.node.currentVersion?.id) { mutableStateOf(false) }
    if (photo) PhotoDetailsBody(model, item) { photo = false } else run {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            Column(Modifier.fillMaxWidth().padding(bottom = AlpineSpace.S4), horizontalAlignment = Alignment.CenterHorizontally) {
                Mark(item, bitmap, box = if (bitmap != null) 120.dp else 88.dp)
                Text(item.name, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S3))
                UnverifiedMark(model, state, item)
                // A copy saved from a link: no mark, only who saved it and what that can't say, in plain muted words.
                val whole = model.inFull(item)
                val saved = remember(whole, state.trust) { whole?.let { savedLineOf(it, state.trust) } }
                model.restoredLine(item, state)?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = AlpineSpace.S6)) }
                saved?.takeIf { item.sentBy == null }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = AlpineSpace.S6)) }
                // A family folder's item as its family's member list reads it (the web's Info): "Verified by Lindqvist family" when every record verified on its word.
                familyVerdict?.verifiedBy?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = AlpineSpace.S6)) }
                familyVerdict?.replacedBy?.forEach { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = AlpineSpace.S6)) }
            }
            Fact("Kind", kindOf(item))
            item.size?.let { Fact("Size", formatBytes(it)) }
            whenText(item.modifiedMillis)?.let { Fact("Changed", it) }
            created?.let { Fact("Added", it) }
            // Who sent it through a link, as they typed it.
            val sent = item.sentBy
            if (sent?.made == true) {
                val whole = model.inFull(item)
                val maker = remember(whole, state.trust) { whole?.let { com.hushos.app.data.trust.makerOf(it, state.trust) } }
                (if (familyName == null) maker else familyVerdict?.maker)?.let { Fact("Added by", it) }
                Fact("From", sent.words)
            } else sent?.let { Fact("Added by", it.words) }
            // What Recent goes by (a rename, a move), said only when neither date above is it.
            whenText(item.recentMillis ?: item.changedMillis)?.takeIf { it != whenText(item.modifiedMillis) && it != created }?.let { Fact("Changed in HushOS", it) }
            folder?.let { Fact("Folder", it, primary = true) }
            familyVerdict?.changedBy?.let { (label, words) -> Fact(label, words) }
            familyVerdict?.writtenBy?.let { Fact("Written by", it) }
            // Written by someone this person's devices first saw and nobody checked (6.4): no mark, and the way to check. In a
            // family taken on first use, the family's verdict names them: a member's check is the family's, anyone else's their own.
            val familySeen = familyVerdict?.seen
            if (familySeen != null) {
                val groupId = model.families.familyOf(item)
                val me = model.currentVault?.api?.session?.userId.orEmpty()
                // Named with the address the family serves (D10), so two members named alike are told apart.
                val named = writerName(familySeen.name, familySeen.email)
                AddedBy(model, com.hushos.app.data.trust.SeenBy(familySeen.name, familySeen.userId, familySeen.email), named, title = writtenAs(item)) {
                    groupId?.let { model.families.memberCheck(it, familySeen.userId, me) }?.let { model.families.checking = it }
                        ?: familySeen.email?.let { model.contactStep = ContactStep.Check(it, familySeen.name) }
                }
            } else if (familyName == null) remember(model.inFull(item), state.trust) { model.seenBy(item, state) }?.let { seen -> AddedBy(model, seen, title = writtenAs(item)) }
            SheetDivider()
            // Who can open it, in words (never "Same as folder"), once it is known; it opens the share sheet.
            // Who can open it, as a whole sentence with you first; it opens the share sheet.
            if (familyName != null) {
                // The family, and everyone outside it the item (or a folder above it) is shared with, for every member to see.
                // Said only once everyone is known: never the family alone while a share or link couldn't be read.
                var who by remember(item.id) { mutableStateOf<com.hushos.app.ui.sharing.FamilyWho>(com.hushos.app.ui.sharing.FamilyWho.Loading) }
                var tries by remember(item.id) { mutableStateOf(0) }
                LaunchedEffect(item.id, item.node.keyEpoch, tries) {
                    who = com.hushos.app.ui.sharing.familyWho(familyName, model.familyGrants(item), item.id, java.time.Instant.now())
                }
                when (val shown = who) {
                    com.hushos.app.ui.sharing.FamilyWho.Loading -> {}
                    is com.hushos.app.ui.sharing.FamilyWho.Lines -> Fact("Who can open", shown.lines.joinToString("\n"), onClick = if (can.share) onShare else null)
                    com.hushos.app.ui.sharing.FamilyWho.Incomplete -> Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = AlpineSpace.S4, end = AlpineSpace.S2),
                        verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).padding(vertical = AlpineSpace.S2)) {
                            Text("Who can open", style = MaterialTheme.typography.bodyLarge)
                            Text(com.hushos.app.ui.sharing.WHO_INCOMPLETE, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                        }
                        androidx.compose.material3.TextButton(onClick = { who = com.hushos.app.ui.sharing.FamilyWho.Loading; tries++ },
                            modifier = Modifier.heightIn(min = 44.dp)) { Text("Try again") }
                    }
                }
            }
            else whoCanOpenSentence(model, state, item)?.let { who -> Fact("Who can open", who, onClick = if (can.share) onShare else null) }
            if (item.isFolder && familyName != null && !can.share) com.hushos.app.ui.sharing.ManageAddLinksRow(model, state, item)
            // A family folder's tags show wherever it opens; only where this phone may write there do they change.
            val tags = state.tagsOf(item)
            if (can.tags || (familyName != null && tags.isNotEmpty())) {
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).then(if (can.tags) Modifier.clickable(onClick = onTags) else Modifier).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                    Text("Tags", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                    if (tags.isEmpty()) Text("None", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    else Row(horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S1)) { for (tag in tags.take(3)) TagPill(tag) }
                }
            }
            if (!item.isFolder && item.node.currentVersion != null && PhotoDetails.offered(item.name, item.metadata.mime)) {
                SheetDivider()
                Fact(PhotoDetails.TITLE, "", onClick = { photo = true })
            }
        }
    }
}

/* What a link brought was added by whoever sent it: its writer changed it since. */
private fun writtenAs(item: Opened) = if (item.sentBy?.made == false) "Changed by" else "Added by"

/*
 * Info's "Added by" for a writer first seen and not checked (docs/optional-verification.md 6.4): their name, then "Not
 * verified" in muted text with Check it's Maya, which the app shows (Main) so it outlives Info's own state.
 */
@Composable
private fun AddedBy(model: DriveViewModel, seen: com.hushos.app.data.trust.SeenBy, label: String = writerName(seen.name, seen.email.takeIf { shownName(seen.name) == null }), title: String, check: (() -> Unit)? = null) {
    val alpine = Alpine.colors
    val first = com.hushos.app.data.trust.firstNameOf(shownName(seen.name) ?: label)
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        // The label keeps its width; a long name with its address wraps in the value's column, never the label.
        Text(title, style = MaterialTheme.typography.bodyLarge)
        Column(horizontalAlignment = Alignment.End, modifier = Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
            Text(label, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.End)
            // Never beside what leaves it no room: the way to check goes under it first.
            FlowRow(horizontalArrangement = Arrangement.End, itemVerticalAlignment = Alignment.CenterVertically) {
                Text("Not verified", fontSize = 13.sp, color = alpine.inkMuted)
                // The dot goes with the way to check, so a narrow column never strands it.
                val open = check ?: seen.email?.let { email -> { model.contactStep = ContactStep.Check(email, seen.name) } }
                open?.let { onCheck ->
                    Text(" · Check it’s $first", fontSize = 13.sp, color = alpine.primary, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.clickable(role = androidx.compose.ui.semantics.Role.Button, onClick = onCheck)
                            .heightIn(min = 32.dp).padding(vertical = 6.dp))
                }
            }
        }
    }
}

/*
 * A label and its value. A short value sits beside the label; a sentence ("You, Sam and anyone
 * with the link") goes on its own line under it, whole, never cut. No link icon here: that is
 * for list rows, where space is short. A tappable one has a chevron.
 */
@Composable
internal fun Fact(label: String, value: String, primary: Boolean = false, onClick: (() -> Unit)? = null) {
    val alpine = Alpine.colors
    val color = if (primary) alpine.primary else alpine.inkMuted
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(horizontal = AlpineSpace.S4),
        verticalAlignment = Alignment.CenterVertically) {
        if (value.length <= 18) {
            Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
            Text(value, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.End, color = color,
                fontWeight = if (primary) FontWeight.Medium else null, modifier = Modifier.padding(start = AlpineSpace.S4))
        } else Column(Modifier.weight(1f).padding(vertical = AlpineSpace.S2)) {
            Text(label, style = MaterialTheme.typography.bodyLarge)
            Text(value, style = MaterialTheme.typography.bodyMedium, color = color, fontWeight = if (primary) FontWeight.Medium else null)
        }
        if (onClick != null) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
    }
}

/*
 * Tags for one item or several: a find-or-add field, each tag with a box (mixed
 * when only some of the items carry it), and Manage tags for the whole list.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ItemTagsSheet(model: DriveViewModel, state: DriveState, items: List<Opened>, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    // Tag id to on (true), off (false), or left as each item has it (null).
    var choice by retain { mutableStateOf<Map<String, Boolean?>>(emptyMap()) }
    var query by rememberSaveable { mutableStateOf("") }
    var colour by rememberSaveable { mutableStateOf(OFFERED_TAG_COLOURS.first()) }
    var managing by retain { mutableStateOf(false) }
    LaunchedEffect(Unit) { model.refreshTags() }
    // The items' place's own list: a family folder's (the family's) or this account's. A selection is one folder's.
    val workspaceId = items.firstOrNull()?.node?.workspaceId
    val family = workspaceId?.takeIf { model.families.isFamilyWorkspace(it) }?.let { model.families.familyNameOf(it) }
    // Null while a family folder's list loads or when it didn't open: nothing is offered then, never another place's list.
    val read = if (workspaceId == null) state.tags else state.tagsIn(workspaceId)
    // Ticked, added to and saved only once the server gave it: until then this phone's copy is looked at.
    val settled = read != null && model.tagsRead(workspaceId)
    val failed = workspaceId?.let { state.familyTags[it.lowercase()] } as? FamilyTags.Unavailable
    val registry = read ?: com.hushos.app.data.drive.TagRegistry.empty()
    val carried = { tagId: String -> items.count { tagId in registry.tagsOf(it.id).map { t -> t.id } } }
    val stateOf = { tagId: String ->
        when (choice[tagId]) {
            true -> ToggleableState.On
            false -> ToggleableState.Off
            null -> when (carried(tagId)) { 0 -> ToggleableState.Off; items.size -> ToggleableState.On; else -> ToggleableState.Indeterminate }
        }
    }
    val typed = query.trim()
    val shown = registry.tags.filter { it.name.contains(typed, ignoreCase = true) }
    val add = {
        if (typed.isNotEmpty() && settled) {
            val name = typed; query = ""
            model.changeTag(workspaceId) { list -> val tag = list.add(name, colour); choice = choice + (tag.id to true) }
        }
    }
    if (managing) { Sheet(onDismissRequest = { managing = false }, full = true) { TagsScreen(model, state, browse = false) { managing = false } }; return }
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S4)) {
            if (items.size == 1) ItemHeader(model, state, items[0], subtitle = "Tags")
            else Text("Tags for ${items.size} items", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
            Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6), verticalAlignment = Alignment.CenterVertically) {
                PillField(
                    value = query, onValueChange = { query = it }, placeholder = "Find or add a tag",
                    leadingIcon = { Icon(Icons.Outlined.Search, null, tint = alpine.inkMuted) },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done), keyboardActions = KeyboardActions(onDone = { add() }),
                    fill = alpine.fill, modifier = Modifier.weight(1f),
                )
                FilledTonalButton(enabled = typed.isNotEmpty() && settled, onClick = add, modifier = Modifier.padding(start = AlpineSpace.S2).height(FieldHeight)) { Text("Add") }
            }
            // The colour a new tag gets. The swatches' own 5dp inset spaces them, so eight 44dp targets fit one line on a phone.
            FlowRow(Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2)) {
                for (c in OFFERED_TAG_COLOURS) Swatch(c, selected = colour == c) { colour = c }
            }
            // My files' own reason is in the message every page shows; a family folder's is said here.
            val unread = failed != null || (family == null && state.tagsRead == false && registry.tags.isEmpty())
            if (unread) Column(Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S3)) {
                val place = model.families.tagPlaces().firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) }
                Text(if (place == null) "Your tags couldn’t be opened" else "The tags in ${place.name} couldn’t be opened", style = MaterialTheme.typography.bodyLarge)
                failed?.let { Text(it.words, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
            } else if (!settled && registry.tags.isEmpty()) com.hushos.app.ui.SkeletonRows(2)
            if (settled && shown.none { it.name.equals(typed, ignoreCase = true) } && typed.isNotEmpty()) SheetRow("Add “$typed”", Icons.Outlined.Add) { add() }
            for (tag in shown) {
                val on = stateOf(tag.id)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).background(if (on == ToggleableState.On) alpine.tint else Color.Transparent)
                        .clickable(enabled = settled, role = Role.Checkbox) { choice = choice + (tag.id to (on != ToggleableState.On)) }.padding(horizontal = AlpineSpace.S6),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    // The box is the control and the dot belongs to the name: a list's 16dp between them, 8dp from dot to name.
                    androidx.compose.material3.TriStateCheckbox(state = on, onClick = null, enabled = settled)
                    Spacer(Modifier.width(AlpineSpace.S4))
                    TagDot(tag.colour, 10.dp)
                    Text(tag.name, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f).padding(start = AlpineSpace.S2))
                    Text("${registry.nodesWith(tag.id).size}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
            }
            if (family == null) Text("Only you see your tags.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S3))
            Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { managing = true }) { Text("Manage tags") }
                Spacer(Modifier.weight(1f))
                TextButton(onClick = dismiss) { Text("Cancel") }
                Button(enabled = settled, onClick = {
                    val changes = choice.filterValues { it != null }
                    if (changes.isNotEmpty()) model.changeTag(workspaceId) { list ->
                        for (item in items) {
                            val now = list.tagsOf(item.id).map { it.id }.toMutableSet()
                            for ((id, on) in changes) if (on == true) now.add(id) else now.remove(id)
                            list.assign(item.id, now)
                        }
                    }
                    dismiss()
                }) { Text("Save") }
            }
        }
    }
}

/* A round tag colour to choose, with a check on the chosen one. */
@Composable
fun Swatch(colour: String, selected: Boolean, onClick: () -> Unit) =
    ColourSwatch(tagColour(colour), onTagColour(colour), com.hushos.app.data.drive.TagRegistry.colourName(colour), selected, onClick)

/*
 * One round colour to choose, the same for tags and folders: a 44dp target, an ink ring round the chosen
 * one and a check in `check`, which is whatever reads on `fill` (inkOn for a fixed colour).
 */
@Composable
fun ColourSwatch(fill: Color, check: Color, name: String, selected: Boolean, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Box(
        Modifier.size(44.dp)
            .then(if (selected) Modifier.border(2.dp, alpine.ink, CircleShape) else Modifier)
            .padding(5.dp).background(fill, CircleShape).clip(CircleShape)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            .semantics { contentDescription = name },
        contentAlignment = Alignment.Center,
    ) { if (selected) Icon(Icons.Outlined.Check, null, tint = check, modifier = Modifier.size(18.dp)) }
}

/*
 * What reads on a colour that is the same in both themes: the light theme's ink or white, whichever
 * contrasts more (the web's inkOn in lib/drive/tags.ts). White on the pastel swatches was about 2.3:1.
 */
fun inkOn(fill: Color): Color {
    val ink = com.hushos.tokens.AlpineLight.Ink
    val l = fill.luminance()
    val onInk = (l + 0.05f) / (ink.luminance() + 0.05f)
    val onWhite = 1.05f / (l + 0.05f)
    return if (onInk >= onWhite) ink else Color.White
}

/*
 * Tag yellow and the ink that reads on it, the web's own values (apps/web/src/styles.css,
 * --tag-yellow / --on-tag-yellow) in its four schemes, so a yellow tag is the same yellow
 * on every client rather than the warning colour.
 */
private object TagYellow {
    val light = Color(0xFFB8860B) to Color(0xFF17203A)
    val dark = Color(0xFFE3B341) to Color(0xFF121833)
    val highLight = Color(0xFF6B4D00) to Color(0xFFFFFFFF)
    val highDark = Color(0xFFFFD966) to Color(0xFF000000)

    fun of(dark: Boolean, high: Boolean) = when {
        high && dark -> highDark
        high -> highLight
        dark -> this.dark
        else -> light
    }
}

/*
 * The ink for a mark drawn on a tag's colour: blue and ink are the theme's and take its own pair, tag
 * yellow has its own, and a fixed colour takes inkOn, as on the web (tagInk).
 */
@Composable
fun onTagColour(value: String): Color {
    val alpine = Alpine.colors
    return when (value) {
        "blue" -> alpine.onPrimary
        "ink" -> alpine.surface
        "yellow" -> TagYellow.of(alpine.dark, alpine.high).second
        else -> inkOn(tagColour(value))
    }
}

/*
 * A tag's colour: the presets the web offers (blue and ink follow the theme; teal
 * and coral are the web's swatches; yellow is the web's tag yellow, its own colour
 * rather than the warning), or the hex a person picked.
 */
@Composable
fun tagColour(value: String): Color {
    val alpine = Alpine.colors
    return when (value) {
        "blue" -> alpine.primary
        "ink" -> alpine.ink
        "yellow" -> TagYellow.of(alpine.dark, alpine.high).first
        "teal" -> Color(0xFF23766D)
        "coral" -> Color(0xFFB4503B)
        else -> value.removePrefix("#").toLongOrNull(16)?.let { Color(0xFF000000 or it) } ?: alpine.inkMuted
    }
}

/* The colours a tag can be given here, the folder swatches as the web offers them; anything else is a custom colour. */
val OFFERED_TAG_COLOURS = com.hushos.app.data.drive.TagRegistry.OFFERED

/* What a file is, the way people say it: "PNG image", "PDF document", not a MIME type. */
fun kindOf(item: Opened): String {
    if (item.isFolder) return "Folder"
    val mime = mimeOf(item) ?: ""
    val ext = item.name.substringAfterLast('.', "").uppercase().takeIf { it.isNotEmpty() && it.length <= 5 }
    return when {
        mime == "application/pdf" -> "PDF document"
        mime.startsWith("image/") -> "${ext ?: "Image"}${if (ext != null) " image" else ""}"
        mime.startsWith("video/") -> "${ext ?: "Video"}${if (ext != null) " video" else ""}"
        mime.startsWith("audio/") -> "${ext ?: "Audio"}${if (ext != null) " audio" else ""}"
        mime.startsWith("text/") -> "${ext ?: "Text"}${if (ext != null) " text" else ""}"
        mime.contains("zip") || mime.contains("compressed") -> "${ext ?: ""} archive".trim()
        ext != null -> "$ext file"
        else -> "File"
    }
}
