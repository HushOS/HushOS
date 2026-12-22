package com.hushos.app.ui.drive

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TooltipAnchorPosition
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.ui.Alpine

/* One action of the selection bar: an icon in the bar while there is room for it, a menu item in More when not. */
class SelectionAction(
    val label: String,
    val icon: ImageVector,
    val enabled: Boolean = true,
    /* Working: a ring in the icon's place (in More's when folded), and `label` says so ("Moving to Trash"). */
    val busy: Boolean = false,
    /* Destructive: danger text in More, and always More's last item. */
    val danger: Boolean = false,
    val onClick: () -> Unit,
)

/*
 * The contextual bar while something is picked, the one for every list that selects (Files and a family's
 * folders, Trash): Clear selection, the count on one line, then `actions` in menu order as icons while
 * they fit, and More with the actions that did not fit, `menu`'s own items, Select all or Deselect all,
 * and a destructive action that did not fit, last. Each icon names itself aloud and on a long press.
 *
 * What fits is measured: the count at the current font size keeps its room, and every 48dp beyond the
 * close button and More holds one more action. At 320dp a bar of five icons once squeezed "1 selected"
 * to a letter per line.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SelectionTopBar(
    count: Int,
    total: Int,
    /* The close button: ends selecting. */
    onClear: () -> Unit,
    onSelectAll: () -> Unit,
    /* Leaves nothing picked and, where the list has a select mode, stays in it: the next tap picks. */
    onDeselectAll: () -> Unit,
    actions: List<SelectionAction>,
    /* False while the list's work runs: no action may be asked for meanwhile. */
    enabled: Boolean = true,
    /* False only when that work is on the selection itself, which then has to stay. */
    clearEnabled: Boolean = enabled,
    menu: @Composable ColumnScope.(close: () -> Unit) -> Unit = {},
) {
    val alpine = Alpine.colors
    val title = "$count selected"
    val titleStyle = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    var more by remember { mutableStateOf(false) }
    BoxWithConstraints {
        val titleWidth = with(density) { measurer.measure(title, titleStyle, maxLines = 1).size.width.toDp() }
        // The bar's edges (4dp each side), the close button and More (48dp each), and the title's own padding (16dp).
        val room = maxWidth - 4.dp * 2 - 48.dp * 2 - 16.dp - titleWidth
        val fits = (room / 48.dp).toInt().coerceIn(0, actions.size)
        val shown = actions.take(fits)
        val folded = actions.drop(fits)
        // Its menu closes as a folded action starts, so More's slot is where that action shows it is under way.
        val foldedBusy = folded.firstOrNull { it.busy }
        TopAppBar(
            title = { Text(title, style = titleStyle, maxLines = 1, overflow = TextOverflow.Ellipsis) },
            navigationIcon = { Labelled("Clear selection") { IconButton(enabled = clearEnabled, onClick = onClear) { Icon(Icons.Outlined.Close, "Clear selection") } } },
            actions = {
                for (action in shown) Labelled(action.label) {
                    IconButton(enabled = enabled && action.enabled && !action.busy, onClick = action.onClick) {
                        // While it runs, the same slot holds a ring the icon's size, so nothing in the bar moves.
                        if (action.busy) BusyRing(action.label)
                        else Icon(action.icon, action.label)
                    }
                }
                Box {
                    Labelled(foldedBusy?.label ?: "More") {
                        IconButton(enabled = enabled && foldedBusy == null, onClick = { more = true }) {
                            if (foldedBusy != null) BusyRing(foldedBusy.label)
                            else Icon(Icons.Outlined.MoreVert, "More")
                        }
                    }
                    DropdownMenu(expanded = more, onDismissRequest = { more = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                        val close = { more = false }
                        for (action in folded.filter { !it.danger }) FoldedItem(action, enabled, close)
                        menu(close)
                        val all = total > 0 && count == total
                        DropdownMenuItem(
                            text = { Text(if (all) "Deselect all" else "Select all") },
                            leadingIcon = { Icon(Icons.Outlined.CheckCircleOutline, null) },
                            enabled = enabled,
                            onClick = { more = false; if (all) onDeselectAll() else onSelectAll() },
                        )
                        for (action in folded.filter { it.danger }) FoldedItem(action, enabled, close)
                    }
                }
            },
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = alpine.tint, scrolledContainerColor = alpine.tint, titleContentColor = alpine.onTint,
                navigationIconContentColor = alpine.onTint, actionIconContentColor = alpine.onTint,
            ),
        )
    }
}

/* The ring in a slot whose action is under way, the icon's size; read aloud as what is under way. */
@Composable
private fun BusyRing(label: String) {
    CircularProgressIndicator(Modifier.size(22.dp).semantics { contentDescription = label }, strokeWidth = 2.dp)
}

/* An action that did not fit the bar, as a menu item: danger text and icon for a destructive one, while it can be pressed. */
@Composable
private fun FoldedItem(action: SelectionAction, enabled: Boolean, close: () -> Unit) {
    val danger = Alpine.colors.danger
    DropdownMenuItem(
        text = { Text(action.label) },
        leadingIcon = { Icon(action.icon, null) },
        // Set as the item's colours, not on the text and icon, so a disabled item still takes Material's disabled ones.
        colors = if (action.danger) MenuDefaults.itemColors(textColor = danger, leadingIconColor = danger) else MenuDefaults.itemColors(),
        enabled = enabled && action.enabled && !action.busy,
        onClick = { close(); action.onClick() },
    )
}

/* An icon button's name on a long press, as the system's own bars do. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Labelled(label: String, content: @Composable () -> Unit) {
    TooltipBox(
        positionProvider = TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Below),
        tooltip = {
            val alpine = Alpine.colors
            Text(label, color = alpine.onSnackbar, style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.background(alpine.snackbar, RoundedCornerShape(4.dp)).padding(horizontal = 8.dp, vertical = 4.dp))
        },
        state = rememberTooltipState(),
    ) { content() }
}
