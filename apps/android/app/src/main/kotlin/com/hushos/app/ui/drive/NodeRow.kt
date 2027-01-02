package com.hushos.app.ui.drive

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.DeleteForever
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.text.font.FontStyle
import com.hushos.app.data.vault.SentBy
import com.hushos.app.data.vault.sentBy
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.UNREADABLE_NAME
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.LocalInfoShown
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.TagDot
import com.hushos.app.ui.sharing.AskedAgain
import com.hushos.app.ui.sharing.AskingAgain
import com.hushos.app.ui.sharing.LossLine
import com.hushos.app.ui.sharing.UnverifiedMark
import com.hushos.app.ui.sharing.WhoCanOpen
import com.hushos.app.ui.sharing.label
import com.hushos.app.ui.sharing.rememberLoss
import com.hushos.app.ui.sharing.whoCanOpen
import com.hushos.app.ui.subtitleGlyph
import com.hushos.core.folderShades
import com.hushos.core.sheetShades
import android.graphics.BitmapFactory
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.unit.sp
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.hushos.app.data.vault.Opened
import com.hushos.tokens.AlpineSpace
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

fun mimeOf(item: Opened): String? = mimeFor(item.name, item.metadata.mime)

/* A file's type: what its metadata says, or, when that says nothing useful, what its name's extension means (.xlsx, .docx, .pdf). */
fun mimeFor(name: String, recorded: String?): String? =
    recorded?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
        ?: android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
        ?: recorded

/* When something changed, as people say it: "Today, 14:02" ("Today" without `time`), "Yesterday", "3 Sept", "3 Sept 2024". */
fun whenText(millis: Long?, time: Boolean = true): String? {
    millis ?: return null
    val zone = ZoneId.systemDefault()
    val at = Instant.ofEpochMilli(millis).atZone(zone)
    val today = LocalDate.now(zone)
    val day = at.toLocalDate()
    // Day and month the en-GB way on every client ("29 Sept"), as the web writes them; the time keeps the phone's own clock.
    val pattern = { skeleton: String -> DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(Locale.UK, skeleton), Locale.UK) }
    return when {
        day == today && !time -> "Today"
        day == today -> "Today, " + DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(at)
        day == today.minusDays(1) -> "Yesterday"
        day.year == today.year -> pattern("dMMM").format(at)
        else -> pattern("dMMMyyyy").format(at)
    }
}

/* Asks for the small picture `item` is drawn with, and again once some were let go of, maybe this one. */
@Composable
fun AskThumbnail(model: DriveViewModel, state: DriveState, item: Opened) {
    LaunchedEffect(thumbnailKey(item), state.thumbnailsGone) { model.thumbnail(item) }
}

/*
 * One node in a list, as the board draws it: 56dp, a 36dp mark, the name, and a
 * line saying who can open it and when it changed. Selecting tints the row and
 * puts a check where the mark was; the row whose Info is open beside the list is
 * tinted too, without the check. ⋮ opens the item sheet.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun NodeRow(
    model: DriveViewModel, state: DriveState, item: Opened, onClick: () -> Unit, onLongClick: () -> Unit,
    /* Takes the date's place: the trash's "Trashed 3 Sept", search's "In Lisbon 2026", a kept file's size. */
    note: String? = null,
    /* Picked while selecting: the row takes the selection tint and its mark becomes a check. */
    selected: Boolean = false,
    /* Something is being done to it (a restore or a delete in the trash): a ring until it is over. */
    working: Boolean = false,
    /* The item sheet; hidden while selecting. */
    onMore: (() -> Unit)? = null,
    selecting: Boolean = false,
    /* Offline and not on this phone: dimmed, and it says so. */
    away: Boolean = false,
    /* The note says something went wrong (the trash's "Couldn’t be restored"): it reads in red. */
    noteIsProblem: Boolean = false,
    /*
     * In Recent, where files from every folder meet: the line leads with where it is, in search's words, and leaves the size
     * and the time of day to Info. The date is when it changed in HushOS, which Recent is ordered by, not the file's own.
     */
    recent: Boolean = false,
) {
    val alpine = Alpine.colors
    AskThumbnail(model, state, item)
    val thumbnail = state.thumbnails[thumbnailKey(item)]
    val bitmap = remember(thumbnail) { thumbnail?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    // Who can open it only when that differs from its folder: an item shared on its own. Otherwise the date, and a file's size.
    val who = shownWho(model, state, item, note)
    val time = when {
        away -> "Not on this phone"
        note != null -> note
        recent -> whenText(item.recentMillis ?: item.changedMillis, time = false)
        else -> listOfNotNull(whenText(item.modifiedMillis), item.size?.let { formatBytes(it) }).joinToString(" · ").ifEmpty { null }
    }
    val place = if (recent) model.placeOf(item)?.let { "In $it" } else null
    val keepProblem = keepProblemOf(model, state, item, note)
    val restored = if (note == null || note.startsWith("In ")) model.restoredLine(item, state) else null
    val showingInfo = LocalInfoShown.current == (item.node.workspaceId to item.id)
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp)
            .background(if (selected || showingInfo) alpine.tint else Color.Transparent)
            .semantics { this.selected = selected }
            .combinedClickable(onClick = { if (restored != null && !selecting) model.sawRestored(item); onClick() }, onLongClick = onLongClick)
            .padding(start = AlpineSpace.S4, end = if (onMore != null && !selecting) AlpineSpace.S1 else AlpineSpace.S4),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(36.dp).alpha(if (away) 0.5f else 1f), contentAlignment = Alignment.Center) {
            if (selected) Box(Modifier.size(36.dp).background(alpine.primary, CircleShape), contentAlignment = Alignment.Center) {
                Icon(Icons.Outlined.Check, "Selected", tint = alpine.onPrimary, modifier = Modifier.size(22.dp))
            } else Mark(item, bitmap)
        }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp).alpha(if (away) 0.5f else 1f)) {
            // A long name gets a second line at large font sizes before it is cut; one line at the usual size.
            val nameLines = if (androidx.compose.ui.platform.LocalDensity.current.fontScale >= 1.5f) 2 else 1
            Text(item.name, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = nameLines, overflow = TextOverflow.Ellipsis)
            ItemLine(model, state, item, who, time, keepProblem, maxLines = 3, color = if (noteIsProblem) alpine.danger else alpine.inkMuted, place = place,
                restored = restored)
        }
        when {
            working -> CircularProgressIndicator(modifier = Modifier.padding(horizontal = 13.dp).size(22.dp), strokeWidth = 2.5.dp)
            // Fetching to open: a small ring on the row, as the drives do, not a banner.
            state.opening[item.id] != null -> {
                val fraction = state.opening[item.id] ?: 0f
                val ring = Modifier.padding(horizontal = 13.dp).size(22.dp)
                if (fraction > 0f) CircularProgressIndicator(progress = { fraction }, modifier = ring, strokeWidth = 2.5.dp)
                else CircularProgressIndicator(modifier = ring, strokeWidth = 2.5.dp)
            }
            onMore != null && !selecting -> IconButton(onClick = onMore) { Icon(Icons.Outlined.MoreVert, "More for ${item.name}", tint = alpine.inkMuted) }
        }
    }
}

/*
 * A row that is in the folder and doesn't open here, as the web shows it: its name unread, said quietly, with when it
 * changed. There is no key or name to act by, so it takes no tap and no selection, and its menu (`onMore`, or a long press;
 * null where this person may not write) holds Move to Trash. `told`: whether this person is told that a key change went by it (the
 * drive's owner, or a manager of the family), who may try it again.
 */
@Composable
fun UnreadableRow(node: NodeView, told: Boolean = false, onMore: (() -> Unit)? = null) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).longPress(onMore).padding(start = AlpineSpace.S4, end = if (onMore != null) AlpineSpace.S1 else AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        UnreadableMark(node)
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp).semantics(mergeDescendants = true) { disabled() }) {
            UnreadableName()
            (unreadableLine(node, told) ?: changedText(node))?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
        }
        if (onMore != null) IconButton(onClick = onMore) { Icon(Icons.Outlined.MoreVert, "More for $UNREADABLE_NAME", tint = alpine.inkMuted) }
    }
}

/*
 * A row the server doesn't have yet (PendingRow): a folder being made, a file waiting to upload. Dimmed as a row that isn't on
 * this phone is, with its own name and what is happening; it takes no tap, long press or selection, and has no menu.
 */
@Composable
fun PendingNodeRow(row: PendingRow) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).pendingShown(row).padding(horizontal = AlpineSpace.S4).semantics(mergeDescendants = true) { disabled() },
        verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp).alpha(0.5f), contentAlignment = Alignment.Center) { if (row.folder) FolderMark() else PageMark(row.name) }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp).alpha(0.5f)) {
            Text(row.name, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(pendingWords(row), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1)
        }
    }
}

internal fun pendingWords(row: PendingRow) = if (row.folder) "Creating" else if (row.makingRoom) com.hushos.app.data.transfers.MakingRoom.WORDS else "Uploading"

/*
 * Says the row is on screen (WriteMarks' `row-shown`) once it is placed with some of it inside the window: not when composed
 * or measured (a lazy list composes and measures rows ahead of the viewport, and places only those in view), and once
 * (WriteMarks keeps which were said).
 */
internal fun Modifier.pendingShown(row: PendingRow): Modifier = onGloballyPositioned { placed ->
    val visible = placed.boundsInWindow()
    if (visible.width <= 0f || visible.height <= 0f) return@onGloballyPositioned
    if (row.folder) com.hushos.app.data.platform.WriteMarks.rowShown(com.hushos.app.data.platform.WriteMarks.CREATE, row.key)
    else com.hushos.app.data.platform.WriteMarks.rowShown(com.hushos.app.data.platform.WriteMarks.UPLOAD, row.key.removePrefix("upload:"))
}

/* A long press and nothing for a tap, which an unreadable row doesn't take. */
internal fun Modifier.longPress(action: (() -> Unit)?): Modifier =
    if (action == null) this else pointerInput(action) { detectTapGestures(onLongPress = { action() }) }

internal fun unreadableLine(node: NodeView, told: Boolean): String? = if (told && node.frozen) "Doesn’t open" else null

/* The question after one whose answer the server refused, for the files that came in meanwhile: about `row`, as it is now. */
class UnreadAgain(val row: NodeView, val again: AskedAgain)

@Composable
fun DeleteUnreadQuestion(model: DriveViewModel, node: NodeView, asking: AskingAgain<UnreadAgain>, dismiss: () -> Unit, again: AskedAgain? = null) {
    val loss = rememberLoss(node.id, again) { model.addLinks.lossWith(node) }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Delete this item forever?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                Text("It and everything in it are deleted. This can’t be undone.")
                LossLine(loss)
            }
        },
        confirmButton = {
            TextButton(enabled = loss.known, onClick = { val told = loss.told; dismiss(); model.deleteUnreadForever(node, told, asking) }) {
                Text("Delete forever", color = if (loss.known) Alpine.colors.danger else Alpine.colors.inkMuted)
            }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/*
 * An unreadable row's sheet: what it is called here, and what may be done with it. One a key change went by may be tried again, and,
 * once a look on this phone found that nothing opens it, deleted for good from here.
 */
@Composable
fun UnreadableActions(model: DriveViewModel, node: NodeView, asking: AskingAgain<UnreadAgain>, dismiss: () -> Unit) {
    var deleting by rememberSaveable { mutableStateOf(false) }
    val told = model.mayPutRight(node)
    if (deleting) return DeleteUnreadQuestion(model, node, asking, dismiss)
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.padding(bottom = AlpineSpace.S4)) {
            UnreadableRow(node, told)
            if (told && node.frozen) SheetRow("Try again", Icons.Outlined.Refresh) { model.tryAgain(node); dismiss() }
            SheetRow("Move to Trash", Icons.Outlined.Delete, danger = true) { model.trashUnread(node); dismiss() }
            if (told && model.opensNowhere(node)) SheetRow("Delete forever", Icons.Outlined.DeleteForever, danger = true) { deleting = true }
        }
    }
}

/* Its plain folder or page: the colour and the type are in the record that didn't open. */
@Composable
internal fun UnreadableMark(node: NodeView, box: Dp = 36.dp) = if (node.isFolder) FolderMark(box) else PageMark("", box)

@Composable
internal fun UnreadableName() = Text(UNREADABLE_NAME, style = MaterialTheme.typography.bodyLarge, fontStyle = FontStyle.Italic, color = Alpine.colors.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)

private fun changedText(node: NodeView): String? = whenText(node.updatedMillis)

/* Who can open it, on its line only when that differs from its folder: an item shared on its own. */
fun shownWho(model: DriveViewModel, state: DriveState, item: Opened, note: String? = null): WhoCanOpen? =
    if (note == null || note.startsWith("In ")) whoCanOpen(model, state, item)?.takeIf { it is WhoCanOpen.People || it == WhoCanOpen.AnyoneWithLink } else null

/* A file of a kept folder that couldn't be kept, or a kept folder with such files: said in red (tried again later; the menu has Retry). */
fun keepProblemOf(model: DriveViewModel, state: DriveState, item: Opened, note: String? = null): String? = if (state.keepFailures.isEmpty()) null else when {
    item.isFolder -> com.hushos.app.data.drive.KeepRules.folderLine(state.keepFailures.count(model.keepKey(item)::brought))
    note != null -> null
    state.keepFailures.any(model.keepKey(item)::failed) -> "Couldn’t be kept"
    else -> null
}

/*
 * The muted line under a name, for a row and a tile alike. While a file is fetched to open, it says so.
 * Where it is (`place`, on Home) leads it; when the whole line has no room for it, it is cut on lines of its own and what
 * follows (who can open it, not on this phone, couldn't be kept) is always shown whole.
 * The link icon (Hush blue) first when anyone with the link can open it, then who can open it, then a small phone
 * (kept on this phone, as Home's row) before `time`, all in the muted colour. One line when it fits;
 * otherwise it wraps up to `maxLines` (large font sizes), breaking only between the "·" parts: each part stays whole.
 * A record this account can't verify the writer of starts the line with the small Unverified mark.
 */
@Composable
fun ItemLine(model: DriveViewModel, state: DriveState, item: Opened, who: WhoCanOpen?, time: String?, keepProblem: String?, maxLines: Int, color: Color, place: String? = null,
             /* Put right here after someone's move or rename: said first, whole, on as many lines as that takes. */
             restored: String? = null) {
    val alpine = Alpine.colors
    // Who sent it through a link, as they typed it.
    val sent = item.sentBy?.line
    val line = state.opening[item.id]?.let { "Opening · ${(it * 100).toInt()}%" } ?: listOfNotNull(place, sent, who?.label(), time).joinToString(" · ")
    val kept = model.keptMark(item, state)
    val opening = state.opening[item.id] != null
    val linked = who == WhoCanOpen.AnyoneWithLink && !opening
    // Up to three of its tags as dots after the line, as iOS and the web mark them.
    val tags = state.tagsOf(item)
    val unverified = !opening && model.marked(item, state)
    if (line.isEmpty() && !kept && keepProblem == null && tags.isEmpty() && !unverified && restored == null) return
    fun text(place: String?, restored: String?, sent: String? = null) = androidx.compose.ui.text.buildAnnotatedString {
        val whole = { part: String -> part.replace(' ', '\u00A0').replace('\u202F', '\u00A0') }
        val parts = { part: String -> part.split(" · ").joinToString(" · ") { whole(it) } }
        if (opening) append(line) else {
            if (restored != null) { append(restored); if (line.isNotEmpty() || kept) append(" · ") }
            // Where it is comes next. A short one stays whole; a long one ("In Lindqvist family › Holiday photos") may wrap at its spaces.
            place?.let { append(if (it.length <= WHOLE_PLACE) whole(it) else it); if (sent != null || who != null || time != null || kept) append(" · ") }
            sent?.let { append(if (it.length <= WHOLE_PLACE) whole(it) else it); if (who != null || time != null || kept) append(" · ") }
            if (linked) { appendInlineContent("link", "\u200B"); append("\u00A0") }
            who?.label()?.let { append(whole(it)); if (time != null || kept) append(" · ") }
            if (kept) { appendInlineContent("phone", "Kept on this phone, "); append("\u00A0") }
            time?.let { append(parts(it)) }
        }
        // Only the problem itself reads in red, after the usual line.
        if (keepProblem != null && !opening) {
            if (length > 0) append(" · ")
            pushStyle(androidx.compose.ui.text.SpanStyle(color = alpine.danger, fontWeight = FontWeight.SemiBold)); append(keepProblem); pop()
        }
    }
    val words = @Composable { Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        val style = MaterialTheme.typography.bodyMedium
        val glyphs = mapOf("link" to subtitleGlyph(Icons.Outlined.Link, alpine.primary), "phone" to subtitleGlyph(Icons.Outlined.Smartphone, alpine.inkMuted))
        val whole = text(place, restored, sent)
        // Worked out again for another line, width or text size.
        var apart by remember(whole, androidx.compose.ui.platform.LocalConfiguration.current) { mutableStateOf(false) }
        if (apart && !opening) Column(Modifier.weight(1f, fill = false)) {
            restored?.let { Text(it, style = style, color = color) }
            place?.let { Text(it, style = style, maxLines = maxLines - 1, overflow = TextOverflow.Ellipsis, color = color) }
            item.sentBy?.let { SentLine(it, style, color) }
            text(null, null).let { if (it.isNotEmpty()) Text(it, style = style, color = color, inlineContent = glyphs) }
        } else if (whole.isNotEmpty()) Text(
            whole, style = style, maxLines = if (restored != null) maxOf(maxLines, 4) else maxLines, overflow = TextOverflow.Ellipsis, color = color, inlineContent = glyphs,
            onTextLayout = { if ((place != null || sent != null) && it.hasVisualOverflow) apart = true },
            modifier = Modifier.weight(1f, fill = false),
        )
        if (tags.isNotEmpty()) Row(
            horizontalArrangement = Arrangement.spacedBy(3.dp),
            modifier = Modifier.semantics(mergeDescendants = true) { contentDescription = "Tags: " + tags.joinToString(", ") { it.name } },
        ) { tags.take(3).forEach { TagDot(it.colour, dark = alpine.dark) } }
    } }
    // The mark leads the line; when both don't fit side by side (large text, a long place), the line goes under it at full width.
    if (unverified) FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(2.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        UnverifiedMark(model, state, item)
        words()
    } else words()
}

/* Who sent a file through a link, on one line: a long name is cut, never the words that say nobody checked it. */
@Composable
fun SentLine(sent: SentBy, style: TextStyle, color: Color) {
    val name = sent.name?.let { if (sent.made) "From $it" else it } ?: return Text(sent.line, style = style, color = color)
    Row(Modifier.clearAndSetSemantics { text = androidx.compose.ui.text.AnnotatedString(sent.line) }) {
        Text(name, style = style, color = color, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        Text(SentBy.BY_LINK, style = style, color = color, maxLines = 1, softWrap = false)
    }
}

/* The longest place kept on one line of its own; past this it wraps like any text. */
private const val WHOLE_PLACE = 24

private val folderBack = PathParser().parsePathString("M0 6a6 6 0 0 1 6-6h14l6 6h24a6 6 0 0 1 6 6v28a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6Z").toPath()
private val folderFront = PathParser().parsePathString("M0 14a6 6 0 0 1 6-6h44a6 6 0 0 1 6 6v26a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V14Z").toPath()
private val sheetOutline = PathParser().parsePathString("M4 1h25.6L43 14.4V50a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3V4a3 3 0 0 1 3-3Z").toPath()
private val sheetCorner = PathParser().parsePathString("M29.5 1v10a3.5 3.5 0 0 0 3.5 3.5h10").toPath()
private val playTriangle = Path().apply { moveTo(8f, 5.5f); lineTo(8f, 18.5f); lineTo(19f, 12f); close() }

/*
 * What an item looks like at a glance: its own thumbnail when it has one (photos,
 * PDF pages, video frames, made at upload), a two-sheet folder, or a plain page
 * with its type on a label.
 */
@Composable
fun Mark(item: Opened, bitmap: ImageBitmap?, box: Dp = 36.dp) {
    val alpine = Alpine.colors
    if (bitmap != null) {
        val shape = RoundedCornerShape(box * 0.22f)
        Box(Modifier.size(box), contentAlignment = Alignment.Center) {
            // A hairline edge, so a white photo still has a shape on a white list.
            Image(bitmap, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.matchParentSize().clip(shape).border(1.dp, alpine.edge, shape))
            if (mimeOf(item)?.startsWith("video/") == true) PlayBadge(box)
        }
        return
    }
    if (item.isFolder) {
        // Its own colour: the shades the Rust core works out from its `colour` attribute,
        // or the plain folder colour when it has none (the web's FolderMark draws the same).
        val shades = remember(item.metadata.attributes) { folderShades(item.metadata.attributes) }
        val front = shades?.let {
            Color((if (alpine.dark) { if (alpine.high) it.darkHighFront else it.darkFront } else { if (alpine.high) it.lightHighFront else it.lightFront }).toInt())
        } ?: alpine.folderFront
        val back = shades?.let {
            Color((if (alpine.dark) { if (alpine.high) it.darkHighBack else it.darkBack } else { if (alpine.high) it.lightHighBack else it.lightBack }).toInt())
        } ?: alpine.folderBack
        Canvas(Modifier.size(box)) {
            val w = size.width * 0.86f
            val s = w / 56f
            translate((size.width - w) / 2, (size.height - 46f * s) / 2) {
                scale(s, s, pivot = Offset.Zero) {
                    drawPath(folderBack, back)
                    drawPath(folderFront, front)
                }
            }
        }
        return
    }
    PageMark(item.name, box)
}

/* A video's play badge, centred on its frame; `box` is the mark's size, which the badge is drawn in proportion to. */
@Composable
fun PlayBadge(box: Dp) {
    Canvas(Modifier.size(box * 0.42f)) {
        drawCircle(Color.Black.copy(alpha = 0.45f))
        val s = size.width / 0.42f * 0.2f / 24f
        translate(size.width / 2 - 12f * s, size.height / 2 - 12f * s) { scale(s, s, pivot = Offset.Zero) { drawPath(playTriangle, Color.White) } }
    }
}

/*
 * A page with its type on a label, in the type's colour: the shades the Rust core works out from the name
 * (sheet_shades), the label in every scheme and the sheet faintly tinted, which high contrast leaves plain. A type
 * with no colour of its own keeps ink and the plain sheet, as the web's SheetMark does. Also for a file that is
 * not an item yet (Save to HushOS's list).
 */
@Composable
fun PageMark(name: String, box: Dp = 36.dp) {
    val alpine = Alpine.colors
    val label = name.substringAfterLast('.', "").uppercase().takeIf { it.isNotEmpty() && it.length <= 4 && it != name.uppercase() }
    val shades = remember(name) { sheetShades(name) }
    val ink = shades?.let { Color((if (alpine.dark) { if (alpine.high) it.darkHighLabel else it.darkLabel } else { if (alpine.high) it.lightHighLabel else it.lightLabel }).toInt()) } ?: alpine.ink
    val tinted = shades?.takeIf { !alpine.high }
    val edge = tinted?.let { Color((if (alpine.dark) it.darkEdge else it.lightEdge).toInt()) } ?: alpine.field
    val fill = tinted?.let { Color((if (alpine.dark) it.darkFill else it.lightFill).toInt()) } ?: alpine.surface
    val measurer = rememberTextMeasurer()
    Canvas(Modifier.size(box)) {
        val w = size.width * 0.66f
        val s = w / 44f
        translate((size.width - w) / 2, (size.height - 54f * s) / 2) {
            scale(s, s, pivot = Offset.Zero) {
                drawPath(sheetOutline, fill)
                drawPath(sheetOutline, edge, style = Stroke(2f))
                drawPath(sheetCorner, edge, style = Stroke(2f))
                if (label == null) {
                    drawRoundRect(alpine.rule, Offset(8f, 22f), Size(22f, 3f), CornerRadius(1.5f))
                    drawRoundRect(alpine.rule, Offset(8f, 29f), Size(27f, 3f), CornerRadius(1.5f))
                    drawRoundRect(alpine.rule, Offset(8f, 36f), Size(18f, 3f), CornerRadius(1.5f))
                }
            }
            if (label != null) {
                // The label is drawn at the screen's scale, so its letters stay crisp.
                val top = 34f * s
                val labelWidth = 27f * s
                drawRoundRect(ink, Offset(6f * s, top), Size(labelWidth, 13f * s), CornerRadius(3f * s))
                val text = measurer.measure(label, TextStyle(color = alpine.surface, fontSize = (8.5f * s).toSp(), fontWeight = FontWeight.Bold))
                drawText(text, topLeft = Offset(6f * s + (labelWidth - text.size.width) / 2, top + (13f * s - text.size.height) / 2))
            }
        }
    }
}

/* The two-sheet folder on its own, for places that are not items (the move picker's rows). */
@Composable
fun FolderMark(box: Dp = 36.dp) {
    val alpine = Alpine.colors
    Canvas(Modifier.size(box)) {
        val w = size.width * 0.86f
        val s = w / 56f
        translate((size.width - w) / 2, (size.height - 46f * s) / 2) {
            scale(s, s, pivot = Offset.Zero) {
                drawPath(folderBack, alpine.folderBack)
                drawPath(folderFront, alpine.folderFront)
            }
        }
    }
}

/* A tag as its dot and name, the way chips and lists show it. */
@Composable
fun TagPill(tag: com.hushos.app.data.drive.Tag, selected: Boolean = false, onClick: (() -> Unit)? = null) {
    val alpine = Alpine.colors
    Row(
        Modifier.clip(RoundedCornerShape(8.dp)).then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .background(if (selected) alpine.tint else Color.Transparent).padding(horizontal = 6.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (selected) Icon(Icons.Outlined.Check, null, tint = alpine.onTint, modifier = Modifier.size(16.dp)) else TagDot(tag.colour, 10.dp)
        Text(tag.name, style = MaterialTheme.typography.bodyLarge, color = if (selected) alpine.onTint else alpine.ink, modifier = Modifier.padding(start = AlpineSpace.S2))
    }
}
