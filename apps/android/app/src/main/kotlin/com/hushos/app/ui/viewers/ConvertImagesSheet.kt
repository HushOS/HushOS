package com.hushos.app.ui.viewers

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.text.input.KeyboardType
import com.hushos.app.data.transfers.ImageConvert
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.core.ImageFormat
import com.hushos.tokens.AlpineSpace

/*
 * Convert, then Format or size (docs/file-tools-design.md, feature (e)): the format, the longest side
 * (the original, 1024, 2048 or 4096 pixels, or one typed; never enlarged), and Remove location and
 * camera details, off by default. Converting keeps the sheet up with its progress and Stop, which asks
 * first; a stop, a refusal or a failure leaves nothing in the folder (ImageConvert.make cleans up).
 */
@Composable
fun ConvertImagesSheet(model: DriveViewModel, images: List<Opened>, dismiss: () -> Unit) {
    // The choices say nothing of the files, so they are saved with the screen's state.
    var format by rememberSaveable { mutableStateOf(ImageFormat.JPEG) }
    var side by rememberSaveable { mutableStateOf("original") }
    var custom by rememberSaveable { mutableStateOf("") }
    var strip by rememberSaveable { mutableStateOf(false) }
    var askingStop by rememberSaveable { mutableStateOf(false) }
    val run by model.convertRun.collectAsState()
    val busy = run.running
    LaunchedEffect(run.done) {
        if (run.done) {
            model.forgetConvertImages()
            dismiss()
        }
    }
    val alpine = Alpine.colors
    // Null keeps each image's size; a custom side that doesn't parse leaves Convert off (customProblem).
    val longest: UInt? = when (side) {
        "original" -> null
        "custom" -> ImageConvert.parseLongest(custom)
        else -> side.toUInt()
    }
    val customProblem = side == "custom" && ImageConvert.parseLongest(custom) == null
    val refused = remember(images) { ImageConvert.refusesSelection(images) }
    val oneFolder = remember(images) { ImagesPdf.oneFolder(images) }

    Sheet(onDismissRequest = { if (!busy) { model.forgetConvertImages(); dismiss() } }, full = true,
        stayOpen = { busy.also { if (it) askingStop = true } }) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S4),
            verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text(if (images.size == 1) "Convert “${images[0].name}”" else "Convert ${images.size} images", style = MaterialTheme.typography.titleLarge)
            if (refused) {
                Text("At most 200 images, each up to 64 MB.", color = alpine.danger)
            } else {
                Text("Format", style = MaterialTheme.typography.titleSmall)
                val formats = listOf(ImageFormat.JPEG to "JPEG", ImageFormat.PNG to "PNG", ImageFormat.WEBP to "WebP")
                SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                    formats.forEachIndexed { i, (value, label) ->
                        SegmentedButton(selected = format == value, onClick = { format = value }, enabled = !busy,
                            shape = SegmentedButtonDefaults.itemShape(i, formats.size)) { Text(label, maxLines = 1) }
                    }
                }
                Text("Longest side", style = MaterialTheme.typography.titleSmall)
                val sides = listOf("original" to "Original") + ImageConvert.LONGEST_SIDES.map { "$it" to "$it" } + listOf("custom" to "Custom")
                SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                    sides.forEachIndexed { i, (value, label) ->
                        SegmentedButton(selected = side == value, onClick = { side = value }, enabled = !busy,
                            shape = SegmentedButtonDefaults.itemShape(i, sides.size)) { Text(label, maxLines = 1) }
                    }
                }
                if (side == "custom") OutlinedTextField(custom, { custom = it }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                    label = { Text("Pixels") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    isError = custom.isNotEmpty() && customProblem,
                    supportingText = if (custom.isNotEmpty() && customProblem) {
                        { Text("Enter 16 to 65,500 pixels.") }
                    } else null)
                Row(Modifier.fillMaxWidth().toggleable(strip, enabled = !busy, role = Role.Checkbox) { strip = it },
                    verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(strip, onCheckedChange = null, enabled = !busy)
                    Text("Remove location and camera details", Modifier.padding(start = AlpineSpace.S2))
                }
            }
            run.progress.takeIf { busy }?.let { (done, all) ->
                Text(if (run.makingRoom) com.hushos.app.data.transfers.MakingRoom.WORDS else "$done of $all ${if (all == 1) "image" else "images"}")
                LinearProgressIndicator(progress = { done.toFloat() / all.coerceAtLeast(1) }, modifier = Modifier.fillMaxWidth())
            }
            if (!oneFolder) Text(ImageConvert.MIXED_FOLDERS, color = alpine.danger)
            run.failure?.let { Text(it, color = alpine.danger) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                if (busy) TextButton(onClick = { askingStop = true }) { Text("Stop") }
                else TextButton(onClick = { model.forgetConvertImages(); dismiss() }) { Text(if (refused) "Close" else "Cancel") }
                if (!refused) TextButton(
                    enabled = !busy && oneFolder && !customProblem,
                    onClick = { model.startConvertImages(images, format, longest, strip) },
                ) { Text("Convert") }
            }
        }
    }
    if (askingStop) AlertDialog(
        onDismissRequest = { askingStop = false },
        title = { Text("Stop converting?") },
        text = { Text("What was converted so far is deleted.") },
        confirmButton = {
            TextButton(onClick = {
                askingStop = false
                model.stopConvertImages()
            }) { Text("Stop", color = Alpine.colors.danger) }
        },
        dismissButton = { TextButton(onClick = { askingStop = false }) { Text("Keep going") } },
    )
}
