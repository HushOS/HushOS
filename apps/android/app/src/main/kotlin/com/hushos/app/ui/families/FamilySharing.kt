package com.hushos.app.ui.families

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.families.FamilyView
import com.hushos.app.data.families.label
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.core.SharingPolicy
import com.hushos.tokens.AlpineSpace

/*
 * Sharing from the family's folders on its page (docs/family-sharing-design.md 1, 5): the setting (a manager's to change,
 * everyone else's to read), and a manager's list of what is shared outside the family, each with End.
 */

/* Sharing: Off, Managers or Everyone. A manager chooses; a list carrying a policy this app doesn't know is changed by nobody here. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SharingSetting(model: DriveViewModel, groupId: String, view: FamilyView, manages: Boolean) {
    val alpine = Alpine.colors
    val families = model.families
    val asking = families.sharingAsk?.takeIf { it.groupId == groupId }
    if (!manages) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            Text("Sharing", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
            Text(view.sharing.label(), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
        return
    }
    // Only the member list last checked is changed, never one kept for reading while a check gets no answer.
    val locked = view.unknownPolicies || asking?.busy == true || families.states[groupId] !is com.hushos.app.data.families.FamilyState.Accepted
    Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) {
        Row(Modifier.padding(bottom = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            Text("Sharing", style = MaterialTheme.typography.bodyLarge)
            if (asking?.busy == true) CircularProgressIndicator(Modifier.padding(start = AlpineSpace.S2).size(16.dp).semantics { contentDescription = "Saving" }, strokeWidth = 2.dp)
        }
        val choices = listOf(SharingPolicy.OFF, SharingPolicy.MANAGERS, SharingPolicy.EVERYONE)
        // The choice under way shows as chosen until the member list is read again.
        val shown = families.sharing(groupId, view)
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
            choices.forEachIndexed { index, choice ->
                SegmentedButton(selected = shown == choice, onClick = { families.askSharing(groupId, choice) }, enabled = !locked,
                    shape = SegmentedButtonDefaults.itemShape(index, choices.size)) { Text(choice.label(), maxLines = 1) }
            }
        }
        if (view.unknownPolicies) Text(com.hushos.app.data.families.UPDATE_TO_CHANGE, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
            modifier = Modifier.padding(top = AlpineSpace.S2))
    }
    // Narrowing ends what the new setting no longer allows: asked first.
    if (asking != null && !asking.busy) AlertDialog(
        onDismissRequest = { families.dismissSharing() },
        title = { Text("Change who can share?") },
        text = { Text("Shares and links this setting no longer allows end now.") },
        confirmButton = { TextButton(onClick = { families.confirmSharing() }) { Text("Change", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { families.dismissSharing() }) { Text("Cancel") } },
    )
}

/* A manager's list: each item shared outside the family, who shared it, with whom or by link, and End. */
@Composable
internal fun SharedOutside(model: DriveViewModel, groupId: String, view: com.hushos.app.data.families.FamilyView) {
    val alpine = Alpine.colors
    val families = model.families
    // Read again when a folder's key change ends as well, whichever device finished it: it ends shares and links, and moves no member list.
    val changing = view.areas.filter { it.rotating }.map { it.workspaceId }.toSet()
    LaunchedEffect(groupId, view.rosterDigest, changing) {
        val session = families.begin() ?: return@LaunchedEffect
        families.loadOutside(groupId, session)
    }
    Subheader("Shared outside the family")
    families.outsideErrors[groupId]?.let { error ->
        Text(error, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
            modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
    }
    val rows = families.sharedOutside[groupId] ?: return
    if (rows.isEmpty()) {
        Text("Nothing is shared outside the family.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
            modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S4))
        return
    }
    for ((share, name) in rows) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = AlpineSpace.S4, end = AlpineSpace.S2, top = AlpineSpace.S2, bottom = AlpineSpace.S2),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(name ?: "An item", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                share.sharedBy?.let { Text("Shared by $it", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                Text(if (share.link) "Link" else "With ${share.grantee}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            TextButton(onClick = { families.askEnd(groupId, share) }, enabled = families.endAsk?.busy != true, modifier = Modifier.heightIn(min = 44.dp)) {
                Text("End", color = alpine.danger)
            }
        }
    }
    families.endAsk?.takeIf { it.groupId == groupId }?.let { ask ->
        AlertDialog(
            onDismissRequest = { families.dismissEnd() },
            title = { Text("End this share?") },
            text = { Text("They can no longer open it. Copies they already saved stay with them.") },
            confirmButton = { TextButton(onClick = { families.confirmEnd() }, enabled = !ask.busy) { Text("End", color = if (ask.busy) alpine.inkMuted else alpine.danger) } },
            dismissButton = { TextButton(onClick = { families.dismissEnd() }, enabled = !ask.busy) { Text("Cancel") } },
        )
    }
}

/* What the last key change did with a folder's shares and links, for the family's managers: kept, by people removed since, ended. */
internal fun carryReportLines(tally: com.hushos.app.data.families.CarryTally): String = tally.lines().joinToString(" ")
