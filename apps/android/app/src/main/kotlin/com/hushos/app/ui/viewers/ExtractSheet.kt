package com.hushos.app.ui.viewers

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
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
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import com.hushos.app.data.transfers.Extract
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.formatBytes
import com.hushos.tokens.AlpineSpace

/*
 * Extract (docs/file-tools-design.md, feature (d)): what the archive holds (read in a tool run), the new
 * folder's name, the password when a file needs one (checked before Extract is offered), and the
 * large-file card past what this phone takes easily. Extracting keeps the sheet up with its progress and
 * Stop, which asks first; a stop, a refusal or a failure leaves nothing in the folder (Extract.run cleans
 * up). The look and the run live in the view model, so a rotation keeps them.
 */
@Composable
fun ExtractSheet(model: DriveViewModel, @Suppress("UNUSED_PARAMETER") state: DriveState, archive: Opened, dismiss: () -> Unit) {
    // The password stays in memory only (never in saved state) across a rotation.
    var password by retain { mutableStateOf("") }
    var tried by retain { mutableStateOf<String?>(null) }
    var askingStop by rememberSaveable { mutableStateOf(false) }
    val run by model.extractRun.collectAsState()
    LaunchedEffect(archive.id, tried) { if (!run.running) model.inspectArchive(archive, tried) }
    LaunchedEffect(run.done) {
        if (run.done) {
            model.forgetExtract()
            dismiss()
        }
    }
    val look = run.look
    val asks = look?.password == Extract.Password.NEEDED || look?.password == Extract.Password.WRONG
    val ready = look?.password == Extract.Password.NONE || look?.password == Extract.Password.OK
    val limits = model.extractLimits()
    val large = look != null && look.total.toULong() > limits.cardBytes
    val alpine = Alpine.colors
    Sheet(onDismissRequest = { if (!run.running) { model.forgetExtract(); dismiss() } }, stayOpen = { run.running.also { if (it) askingStop = true } }) {
        Column(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text("Extract", style = MaterialTheme.typography.titleLarge)
            if (look == null && run.failure == null) Text("Reading the archive", color = alpine.inkMuted)
            look?.let {
                Text("Into a new folder, “${Extract.folderName(archive.name)}”")
                val files = if (it.files == 1) "1 file" else "${it.files} files"
                val folders = when (it.folders) { 0 -> ""; 1 -> ", 1 folder"; else -> ", ${it.folders} folders" }
                Text("$files$folders, ${formatBytes(it.total)}", color = alpine.inkMuted)
                if (it.left > 0) Text(if (it.left == 1) "1 item won’t be extracted: a link, a special file or an unsafe path."
                    else "${it.left} items won’t be extracted: links, special files or unsafe paths.")
                if (asks) {
                    OutlinedTextField(password, { value -> password = value }, Modifier.fillMaxWidth(), enabled = !run.running && !run.checking,
                        singleLine = true, label = { Text("Password") }, visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        isError = it.password == Extract.Password.WRONG && !run.checking,
                        supportingText = if (it.password == Extract.Password.WRONG && !run.checking) ({ Text("That password doesn’t open this archive.") }) else null)
                }
                if (large && ready) Text("Extracting takes a while and uses ${formatBytes(it.total)} of your storage.")
            }
            run.progress?.takeIf { run.running }?.let { progress ->
                val (line, fraction) = when (progress) {
                    is Extract.Progress.Folders -> "Making folders, ${progress.done} of ${progress.of}" to progress.done.toFloat() / progress.of.coerceAtLeast(1)
                    is Extract.Progress.Files -> "${progress.done} of ${progress.of} files" to progress.done.toFloat() / progress.of.coerceAtLeast(1)
                    Extract.Progress.Saving -> "Saving" to 1f
                }
                Text(if (run.makingRoom) com.hushos.app.data.transfers.MakingRoom.WORDS else line)
                LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
            }
            run.failure?.let { Text(it, color = alpine.danger) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                if (run.running) TextButton(onClick = { askingStop = true }) { Text("Stop") }
                else TextButton(onClick = { model.forgetExtract(); dismiss() }) { Text(if (look == null && run.failure != null) "Close" else "Cancel") }
                if (asks) {
                    TextButton(enabled = !run.checking && !run.running && password.isNotEmpty(), onClick = { tried = password }) { Text("Open") }
                } else if (look != null) {
                    TextButton(enabled = ready && !run.checking && !run.running, onClick = {
                        model.startExtract(archive, if (look.password == Extract.Password.OK) tried else null)
                    }) { Text(if (large) "Continue" else "Extract") }
                }
            }
        }
    }
    if (askingStop) AlertDialog(
        onDismissRequest = { askingStop = false },
        title = { Text("Stop extracting?") },
        text = { Text("What was extracted so far is deleted.") },
        confirmButton = {
            TextButton(onClick = {
                askingStop = false
                model.stopExtract()
            }) { Text("Stop", color = Alpine.colors.danger) }
        },
        dismissButton = { TextButton(onClick = { askingStop = false }) { Text("Keep going") } },
    )
}
