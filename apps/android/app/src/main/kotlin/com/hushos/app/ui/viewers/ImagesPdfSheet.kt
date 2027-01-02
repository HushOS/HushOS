package com.hushos.app.ui.viewers

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DragHandle
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.runtime.toMutableStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.Mark
import com.hushos.app.ui.drive.SheetRow
import com.hushos.app.ui.drive.formatBytes
import com.hushos.app.ui.drive.AskThumbnail
import com.hushos.app.ui.drive.thumbnailKey
import com.hushos.core.PageSize
import com.hushos.tokens.AlpineSpace

/*
 * Convert, then One PDF (docs/file-tools-design.md, feature (b)): the images in a list to put in
 * order (long-press a row's handle and drag, or its Move earlier and Move later buttons, which
 * TalkBack also offers as actions), the page size and margins, and the name, the first image's
 * with `.pdf`. Making it keeps the sheet up with its progress and Stop, which asks first; a stop, a
 * refusal or a failure leaves nothing in the folder (ImagesPdf.make cleans up).
 */
@Composable
fun ImagesPdfSheet(model: DriveViewModel, state: DriveState, images: List<Opened>, dismiss: () -> Unit) {
    // The order and the typed name (file names) are kept in memory across a rotation or a fold; the page size and
    // margins, which say nothing of the files, are saved with the screen's state.
    val order: SnapshotStateList<Opened> = retain { images.toMutableStateList() }
    var size by rememberSaveable { mutableStateOf(ImagesPdf.defaultSize()) }
    var margin by rememberSaveable { mutableStateOf(false) }
    // What the person typed; until then the name follows the first image.
    var typed by retain { mutableStateOf<String?>(null) }
    var askingStop by rememberSaveable { mutableStateOf(false) }
    // The run itself lives in the view model, so a rotation neither loses nor stops it.
    val run by model.pdfRun.collectAsState()
    val busy = run.running
    val progress = run.progress.takeIf { busy }
    val failure = run.failure
    LaunchedEffect(run.done) {
        if (run.done) {
            model.forgetImagesPdf()
            dismiss()
        }
    }
    val name = typed ?: ImagesPdf.pdfName(order.firstOrNull()?.name.orEmpty())
    val total = order.sumOf { it.size ?: 0L }
    val stage = ImagesPdf.stage(order.size, total)
    val alpine = Alpine.colors

    fun move(from: Int, to: Int) {
        if (to !in order.indices || from == to) return
        order.add(to, order.removeAt(from))
    }

    // While it runs, a swipe or a tap outside never hides the sheet (its progress and Stop with it): it asks to Stop.
    val rowHeight = 64.dp
    val rowPx = with(LocalDensity.current) { rowHeight.toPx() }
    Sheet(onDismissRequest = { if (!busy) { model.forgetImagesPdf(); dismiss() } }, full = true,
        stayOpen = { busy.also { if (it) askingStop = true } }) {
        // A list drawn as it scrolls: only the rows on screen are composed, and only their thumbnails asked for.
        LazyColumn(Modifier.padding(horizontal = AlpineSpace.S4), contentPadding = PaddingValues(bottom = AlpineSpace.S4),
            verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            item { Text("One PDF", style = MaterialTheme.typography.titleLarge) }
            item { Text("Order", style = MaterialTheme.typography.titleSmall) }
            items(order, key = { it.id }) { item ->
                    val index = order.indexOf(item)
                    // Keyed by the image, so its row (and a drag under way) moves with it when the order changes.
                    var lifted by remember { mutableFloatStateOf(0f) }
                    var dragging by remember { mutableStateOf(false) }
                    val locked by rememberUpdatedState(busy)
                    Row(
                        Modifier.fillMaxWidth().height(rowHeight)
                            .graphicsLayer { translationY = lifted; shadowElevation = if (dragging) 8f else 0f }
                            .background(alpine.surface)
                            .semantics {
                                stateDescription = "${index + 1} of ${order.size}"
                                customActions = listOf(
                                    CustomAccessibilityAction("Move earlier") { move(index, index - 1); true },
                                    CustomAccessibilityAction("Move later") { move(index, index + 1); true },
                                )
                            },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AskThumbnail(model, state, item)
                        val thumbnail = state.thumbnails[thumbnailKey(item)]
                        // Decoded at the size it is drawn, not the stored 512 px.
                        val edge = with(LocalDensity.current) { 40.dp.roundToPx() }
                        val bitmap = remember(thumbnail, edge) { thumbnail?.let { smallBitmap(it, edge) } }
                        Mark(item, bitmap, box = 40.dp)
                        Spacer(Modifier.width(AlpineSpace.S3))
                        Text(item.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        IconButton(enabled = !busy && index > 0, onClick = { move(index, index - 1) }) {
                            Icon(Icons.Outlined.KeyboardArrowUp, "Move ${item.name} earlier")
                        }
                        IconButton(enabled = !busy && index < order.lastIndex, onClick = { move(index, index + 1) }) {
                            Icon(Icons.Outlined.KeyboardArrowDown, "Move ${item.name} later")
                        }
                        // Long-press the handle, then drag: the row swaps with each neighbour it passes half way.
                        Icon(Icons.Outlined.DragHandle, null, tint = alpine.inkMuted, modifier = Modifier.size(44.dp).padding(10.dp)
                            .pointerInput(item.id) {
                                detectDragGesturesAfterLongPress(
                                    onDragStart = { dragging = true },
                                    onDragEnd = { dragging = false; lifted = 0f },
                                    onDragCancel = { dragging = false; lifted = 0f },
                                ) { change, amount ->
                                    if (locked) return@detectDragGesturesAfterLongPress
                                    change.consume()
                                    lifted += amount.y
                                    val at = order.indexOfFirst { it.id == item.id }
                                    if (lifted > rowPx / 2 && at < order.lastIndex) { move(at, at + 1); lifted -= rowPx }
                                    else if (lifted < -rowPx / 2 && at > 0) { move(at, at - 1); lifted += rowPx }
                                }
                            })
                    }
            }
            item { Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text("Page size", style = MaterialTheme.typography.titleSmall)
            val sizes = listOf(PageSize.FIT to "Fit to each image", PageSize.A4 to "A4", PageSize.LETTER to "US Letter")
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                sizes.forEachIndexed { i, (value, label) ->
                    SegmentedButton(selected = size == value, onClick = { size = value }, enabled = !busy,
                        shape = SegmentedButtonDefaults.itemShape(i, sizes.size)) { Text(label, maxLines = 1) }
                }
            }
            Text("Margins", style = MaterialTheme.typography.titleSmall)
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                listOf(false to "None", true to "12 mm").forEachIndexed { i, (value, label) ->
                    SegmentedButton(selected = margin == value, onClick = { margin = value }, enabled = !busy,
                        shape = SegmentedButtonDefaults.itemShape(i, 2)) { Text(label) }
                }
            }
            OutlinedTextField(name, { typed = it }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true, label = { Text("Name") })
            Text("Location, camera and other photo details are left out.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            when (stage) {
                ImagesPdf.Stage.OFFER -> Text("The images come to ${formatBytes(total)}. Making the PDF may be slow here.")
                ImagesPdf.Stage.CEILING -> Text("One PDF holds at most ${ImagesPdf.limits.maxImages} images and 256 MB.",
                    color = alpine.danger)
                ImagesPdf.Stage.FINE -> {}
            }
            progress?.let { (done, all) ->
                Text(if (run.makingRoom) com.hushos.app.data.transfers.MakingRoom.WORDS else if (done < all) "$done of $all ${if (all == 1) "image" else "images"}" else "Saving")
                LinearProgressIndicator(progress = { done.toFloat() / all.coerceAtLeast(1) }, modifier = Modifier.fillMaxWidth())
            }
            // One folder for all of them, or nothing is converted (search results can mix folders).
            val oneFolder = remember(images) { ImagesPdf.oneFolder(images) }
            if (!oneFolder) Text(ImagesPdf.MIXED_FOLDERS, color = alpine.danger)
            failure?.let { Text(it, color = alpine.danger) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                if (busy) TextButton(onClick = { askingStop = true }) { Text("Stop") }
                else TextButton(onClick = { model.forgetImagesPdf(); dismiss() }) { Text("Cancel") }
                val trimmed = name.trim()
                TextButton(
                    enabled = !busy && oneFolder && stage != ImagesPdf.Stage.CEILING && trimmed.isNotEmpty() && '/' !in trimmed,
                    onClick = { model.startImagesPdf(images, order.toList(), size, margin, trimmed) },
                ) {
                    Icon(Icons.Outlined.PictureAsPdf, null, Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(if (stage == ImagesPdf.Stage.OFFER) "Continue" else "Make PDF")
                }
            }
            } }
        }
    }
    if (askingStop) AlertDialog(
        onDismissRequest = { askingStop = false },
        title = { Text("Stop making the PDF?") },
        text = { Text("What was made so far is deleted.") },
        confirmButton = {
            TextButton(onClick = {
                askingStop = false
                // The run cleans up and says how it stopped; the sheet shows that.
                model.stopImagesPdf()
            }) { Text("Stop", color = Alpine.colors.danger) }
        },
        dismissButton = { TextButton(onClick = { askingStop = false }) { Text("Keep going") } },
    )
}

/* A thumbnail decoded to about `edge` pixels across (a power-of-two step down), not its stored size. */
private fun smallBitmap(bytes: ByteArray, edge: Int): androidx.compose.ui.graphics.ImageBitmap? {
    val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
    android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    var sample = 1
    while (minOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= edge) sample *= 2
    val options = android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }
    return android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
}

/* Convert's choices for images: another format or size, or One PDF. */
@Composable
fun ConvertSheet(formatOrSize: () -> Unit, onePdf: () -> Unit, dismiss: () -> Unit) {
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.padding(bottom = AlpineSpace.S4)) {
            SheetRow("Format or size", Icons.Outlined.Image) { formatOrSize() }
            SheetRow("One PDF", Icons.Outlined.PictureAsPdf) { onePdf() }
        }
    }
}
