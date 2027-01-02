package com.hushos.app.ui.viewers

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.hushos.app.data.transfers.Compress
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.formatBytes
import com.hushos.tokens.AlpineSpace

/*
 * Compress (docs/file-tools-design.md, feature (f)): the selection walked (every folder listed, the caps
 * counted as it goes), what the zip will hold, its name (the next free one in the folder, editable), and
 * the large-file card past 256 MB of files. Compressing keeps the sheet up with its progress and Stop,
 * which asks first; a stop, a refusal or a failure leaves nothing in the folder (Compress.run cleans up).
 * The walk and the run live in the view model, so a rotation keeps them.
 */
@Composable
fun CompressSheet(model: DriveViewModel, @Suppress("UNUSED_PARAMETER") state: DriveState, items: List<Opened>, dismiss: () -> Unit) {
    var askingStop by rememberSaveable { mutableStateOf(false) }
    var typed by rememberSaveable { mutableStateOf<String?>(null) }
    val run by model.compressRun.collectAsState()
    LaunchedEffect(items.map { it.id }) { if (!run.running) model.walkForCompress(items) }
    LaunchedEffect(run.done) {
        if (run.done) {
            model.forgetCompress()
            dismiss()
        }
    }
    val walked = run.walked
    val name = (typed ?: run.name ?: "").trim()
    val large = walked != null && walked.plan.total > Compress.limits.cardBytes
    val alpine = Alpine.colors
    val title = if (items.size == 1) "Compress “${items[0].name}”" else "Compress ${items.size} items"
    Sheet(onDismissRequest = { if (!run.running) { model.forgetCompress(); dismiss() } }, stayOpen = { run.running.also { if (it) askingStop = true } }) {
        Column(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text(title, style = MaterialTheme.typography.titleLarge)
            if (walked == null && run.failure == null) Text("Counting the files", color = alpine.inkMuted)
            walked?.let {
                OutlinedTextField(typed ?: run.name ?: "", { value -> typed = value }, Modifier.fillMaxWidth(), enabled = !run.running,
                    singleLine = true, label = { Text("Name") }, isError = name.isNotEmpty() && !com.hushos.core.compressNameValid(name),
                    supportingText = if (name.isNotEmpty() && !com.hushos.core.compressNameValid(name)) ({ Text("Drive can’t save a file under that name.") }) else null)
                val files = if (it.plan.files == 1u) "1 file" else "${it.plan.files} files"
                val folders = when (it.plan.folders) { 0u -> ""; 1u -> ", 1 folder"; else -> ", ${it.plan.folders} folders" }
                Text("$files$folders, ${formatBytes(it.plan.total.toLong())}", color = alpine.inkMuted)
                if (large) Text("Compressing ${formatBytes(it.plan.total.toLong())} takes a while.")
            }
            run.progress?.takeIf { run.running }?.let { progress ->
                val (line, fraction) = when (progress) {
                    is Compress.Progress.Reading -> "Reading ${progress.done} of ${progress.of} ${if (progress.of == 1) "file" else "files"}" to
                        progress.done.toFloat() / progress.of.coerceAtLeast(1)
                    Compress.Progress.Saving -> "Saving" to null
                }
                Text(if (run.makingRoom) com.hushos.app.data.transfers.MakingRoom.WORDS else line)
                if (fraction != null) LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                else LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
            run.failure?.let { Text(it, color = alpine.danger) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                if (run.running) TextButton(onClick = { askingStop = true }) { Text("Stop") }
                else TextButton(onClick = { model.forgetCompress(); dismiss() }) { Text(if (walked == null && run.failure != null) "Close" else "Cancel") }
                if (walked != null) {
                    TextButton(enabled = !run.running && com.hushos.core.compressNameValid(name), onClick = { model.startCompress(name) }) {
                        Text(if (large) "Continue" else "Compress")
                    }
                }
            }
        }
    }
    if (askingStop) AlertDialog(
        onDismissRequest = { askingStop = false },
        title = { Text("Stop compressing?") },
        text = { Text("The zip won’t be saved.") },
        confirmButton = {
            TextButton(onClick = {
                askingStop = false
                model.stopCompress()
            }) { Text("Stop", color = Alpine.colors.danger) }
        },
        dismissButton = { TextButton(onClick = { askingStop = false }) { Text("Keep going") } },
    )
}
