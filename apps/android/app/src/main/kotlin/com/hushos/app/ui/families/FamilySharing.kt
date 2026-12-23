package com.hushos.app.ui.families

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDropDown
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.families.FamilyView
import com.hushos.app.data.families.label
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.account.SettingsGroup
import com.hushos.app.ui.account.SettingsNote
import com.hushos.app.ui.account.SettingsRow
import com.hushos.app.ui.account.settingsRow
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.Mark
import com.hushos.app.ui.drive.PageMark
import com.hushos.core.SharingPolicy
import com.hushos.tokens.AlpineSpace

internal const val WHO_CAN_SHARE = "Who can share outside the family"

/*
 * Sharing from the family's folders on its page (docs/family-sharing-design.md 1, 5): who can share outside the family (a
 * manager's to change, everyone else's to read), and a manager's list of what is, where there is any, each with End.
 */

/* No one, Managers or Everyone. A manager chooses; a list carrying a policy this app doesn't know is changed by nobody here. */
@Composable
internal fun SharingSetting(model: DriveViewModel, groupId: String, view: FamilyView, manages: Boolean) {
    val alpine = Alpine.colors
    val families = model.families
    val asking = families.sharingAsk?.takeIf { it.groupId == groupId }
    if (!manages) {
        SettingsGroup { SettingsRow(WHO_CAN_SHARE, view.sharing.label()) }
        return
    }
    // Only the member list last checked is changed, never one kept for reading while a check gets no answer.
    val locked = view.unknownPolicies || asking?.busy == true || families.states[groupId] !is com.hushos.app.data.families.FamilyState.Accepted
    // The choice under way shows as chosen until the member list is read again.
    val shown = families.sharing(groupId, view)
    var menu by remember { mutableStateOf(false) }
    SettingsGroup {
        Box {
            Row(Modifier.settingsRow(Modifier.clickable(enabled = !locked, onClickLabel = "Change") { menu = true }), verticalAlignment = Alignment.CenterVertically) {
                FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(WHO_CAN_SHARE, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.padding(end = AlpineSpace.S3))
                    Text(shown.label(), style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
                }
                if (asking?.busy == true) CircularProgressIndicator(Modifier.padding(start = AlpineSpace.S2).size(16.dp).semantics { contentDescription = "Saving" }, strokeWidth = 2.dp)
                else Icon(Icons.Outlined.ArrowDropDown, null, tint = if (locked) alpine.inkMuted.copy(alpha = 0.4f) else alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S1))
            }
            Box(Modifier.align(Alignment.BottomEnd)) {
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    for (choice in listOf(SharingPolicy.OFF, SharingPolicy.MANAGERS, SharingPolicy.EVERYONE)) DropdownMenuItem(
                        text = { Text(choice.label()) }, modifier = Modifier.semantics { selected = choice == shown },
                        trailingIcon = if (choice == shown) ({ Icon(Icons.Outlined.Check, null, tint = alpine.primary) }) else null,
                        onClick = { menu = false; families.askSharing(groupId, choice) },
                    )
                }
            }
        }
    }
    if (view.unknownPolicies) SettingsNote(com.hushos.app.data.families.UPDATE_TO_CHANGE)
    // Narrowing ends what the new setting no longer allows: asked first.
    if (asking != null && !asking.busy) AlertDialog(
        onDismissRequest = { families.dismissSharing() },
        title = { Text("Change who can share?") },
        text = { Text("Shares and links this setting no longer allows end now.") },
        confirmButton = { TextButton(onClick = { families.confirmSharing() }) { Text("Change", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { families.dismissSharing() }) { Text("Cancel") } },
    )
}

/* A manager's list, only with something in it: each item shared outside the family, with whom or by link, who shared it, and End. */
@Composable
internal fun SharedOutside(model: DriveViewModel, groupId: String, view: FamilyView) {
    val alpine = Alpine.colors
    val families = model.families
    LaunchedEffect(view.sharesAsOf) {
        val session = families.begin() ?: return@LaunchedEffect
        families.loadOutside(groupId, session)
    }
    val error = families.outsideErrors[groupId]
    val rows = families.sharedOutside[groupId].orEmpty()
    if (error == null && rows.isEmpty()) return
    SettingsGroup("Shared outside the family") {
        if (error != null) Row(Modifier.settingsRow(), verticalAlignment = Alignment.CenterVertically) {
            Text("Couldn’t load what’s shared.", style = MaterialTheme.typography.bodyMedium, color = alpine.danger, modifier = Modifier.weight(1f))
            TextButton(onClick = { families.loadOutside(groupId) }, modifier = Modifier.heightIn(min = 44.dp)) { Text("Try again") }
        }
        for ((share, item) in rows) key(share.id) {
            val name = item?.name ?: "An item"
            Row(Modifier.settingsRow(), verticalAlignment = Alignment.CenterVertically) {
                if (item != null) Mark(item, null) else PageMark("")
                Column(Modifier.weight(1f).padding(start = AlpineSpace.S4).semantics(mergeDescendants = true) {}) {
                    Text(name, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    // Whole: this is who can see it.
                    Text(listOfNotNull(if (share.link) (if (share.hasPassword) "Anyone with the link and its password" else "Anyone with the link") else "With ${share.grantee}", share.sharedBy?.let { "shared by $it" }).joinToString(" · "),
                        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
                Box {
                    var menu by remember { mutableStateOf(false) }
                    IconButton(onClick = { menu = true }, enabled = families.endAsk?.busy != true, modifier = Modifier.offset(x = 12.dp)) { Icon(Icons.Outlined.MoreVert, "More for $name", tint = alpine.inkMuted) }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                        DropdownMenuItem(text = { Text("End this share", color = alpine.danger) }, onClick = { menu = false; families.askEnd(groupId, share) })
                    }
                }
            }
        }
    }
    families.endAsk?.takeIf { it.groupId == groupId }?.let { ask ->
        AlertDialog(
            onDismissRequest = { families.dismissEnd() },
            title = { Text("End this share?") },
            text = { Text("They can’t open it any more. Copies they saved stay with them.") },
            confirmButton = { TextButton(onClick = { families.confirmEnd() }, enabled = !ask.busy) { Text("End", color = if (ask.busy) alpine.inkMuted else alpine.danger) } },
            dismissButton = { TextButton(onClick = { families.dismissEnd() }, enabled = !ask.busy) { Text("Cancel") } },
        )
    }
}

/* What the last key change did with a folder's shares and links, for the family's managers: kept, by people removed since, ended. */
internal fun carryReportLines(tally: com.hushos.app.data.families.CarryTally): String = tally.lines().joinToString(" ")
