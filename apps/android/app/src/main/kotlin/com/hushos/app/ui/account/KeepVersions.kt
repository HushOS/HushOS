package com.hushos.app.ui.account

import androidx.activity.compose.LocalActivity
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import com.hushos.app.data.drive.VersionKeep
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel

private const val KEEP_VERSIONS = "Keep versions"

/*
 * How long a drive keeps earlier versions: this account's own files, or all of a family's folders, which have one time between them
 * (`workspaceId`: any of them). A longer one is taken at once; a shorter one deletes something a day later, so it says what first and
 * is saved only from there. Nothing where the server keeps none longer, or hasn't said. The page asks for it
 * (`refreshVersionTime`). `mayWrite`: whether this phone may change anything there now; without it the time is only said.
 */
@Composable
internal fun KeepVersions(model: DriveViewModel, state: DriveState, workspaceId: String, mayWrite: Boolean = true) {
    val activity = LocalActivity.current
    DisposableEffect(workspaceId) { onDispose { if (activity?.isChangingConfigurations != true) model.leaveVersionPick(workspaceId) } }
    val read = state.versionTimes[workspaceId]?.takeIf { it.shows } ?: return
    // Over what was read before, which may have changed since.
    if (read.failed) SettingsGroup { NotRead("Couldn’t load how long versions are kept.", trying = false) { model.refreshVersionTime(workspaceId) } }
    val time = read.time ?: return
    val words = time.words()
    val mayChoose = time.mayChoose && mayWrite
    if (words == null && !mayChoose) return
    val pick = state.versionPick?.takeIf { it.workspaceId == workspaceId }
    SettingsGroup {
        if (mayChoose) SettingsChoice(KEEP_VERSIONS, VersionKeep.entries, pick?.keep ?: time.chosen, { it.says }, locked = state.versionPick != null, busy = pick != null && pick.asks == null) { keep ->
            if (keep != time.chosen) model.pickVersionTime(workspaceId, keep)
        }
        else SettingsRow(KEEP_VERSIONS, time.counts.says)
    }
    words?.let { SettingsNote(it) }
    if (pick?.asks != null) AlertDialog(
        onDismissRequest = { model.answerVersionPick(pick, save = false) },
        title = { Text("Keep versions for ${pick.keep.says}?") },
        text = { Text(pick.question) },
        confirmButton = { TextButton(onClick = { model.answerVersionPick(pick, save = true) }) { Text("Keep for ${pick.keep.says}", color = Alpine.colors.danger) } },
        dismissButton = { TextButton(onClick = { model.answerVersionPick(pick, save = false) }) { Text("Cancel") } },
    )
}
