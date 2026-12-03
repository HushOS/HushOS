package com.hushos.app.ui.viewers

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FlipToBack
import androidx.compose.material.icons.outlined.FlipToFront
import androidx.compose.material.icons.outlined.FormatSize
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.LineWeight
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.hushos.app.data.editor.ImageMarking
import com.hushos.app.data.editor.ImageRender
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.ColourPicker
import com.hushos.core.ImageEditOp
import com.hushos.core.MarkOrder
import com.hushos.core.imageEditPresets
import com.hushos.tokens.AlpineSpace
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.roundToInt

/* An icon of the editor's one row, its name on a long press and for TalkBack. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BarIcon(label: String, enabled: Boolean = true, onClick: () -> Unit, content: @Composable () -> Unit) {
    TooltipBox(TooltipDefaults.rememberPlainTooltipPositionProvider(), { PlainTooltip { Text(label) } }, rememberTooltipState()) {
        IconButton(onClick = onClick, enabled = enabled, modifier = Modifier.size(48.dp)) { content() }
    }
}

@Composable
internal fun BarIcon(icon: ImageVector, label: String, enabled: Boolean = true, onClick: () -> Unit) = BarIcon(label, enabled, onClick) { Icon(icon, label) }

/*
 * What a mark looks like and what can be done with it, in the tools' place: the way back to them, its colour, its thickness (a
 * text's size), Delete, and the rest behind the three dots. With a tool chosen and nothing selected they are the next mark's.
 */
@Composable
internal fun RowScope.MarkBar(marking: ImageMarking, unit: Double, enabled: Boolean) {
    val alpine = Alpine.colors
    BarIcon(Icons.AutoMirrored.Outlined.ArrowBack, ImageEditorWords.ALL_TOOLS) { marking.choose(null) }
    Spacer(Modifier.weight(1f))
    var colouring by remember { mutableStateOf(false) }
    Box {
        BarIcon(ImageEditorWords.COLOUR, enabled, { marking.beginRun(); colouring = true }) {
            Swatch(marking.colour, 24.dp, Modifier.semantics { contentDescription = ImageEditorWords.COLOUR })
        }
        DropdownMenu(colouring, { colouring = false }) { Colours(marking) }
    }
    marking.sizes?.let { (least, _, most) ->
        val text = marking.settings == ImageMarking.Tool.TEXT
        val label = if (text) ImageEditorWords.SIZE else ImageEditorWords.THICKNESS
        var sizing by remember { mutableStateOf(false) }
        Box {
            BarIcon(if (text) Icons.Outlined.FormatSize else Icons.Outlined.LineWeight, label, enabled) { marking.beginRun(); sizing = true }
            DropdownMenu(sizing, { sizing = false }) {
                // The same way along the slider is the same times larger anywhere on it.
                val (low, ratio) = least.toDouble() to (most.toDouble() / least.toDouble()).coerceAtLeast(1.0001)
                var dragging by remember { mutableStateOf(false) }
                Slider(
                    (ln(marking.markSize.toDouble() / low) / ln(ratio)).toFloat().coerceIn(0f, 1f),
                    { at ->
                        if (!dragging) marking.beginRun()
                        dragging = true
                        marking.resize((low * ratio.pow(at.toDouble())).roundToInt().toUInt())
                    },
                    onValueChangeFinished = { dragging = false },
                    modifier = Modifier.width(240.dp).padding(horizontal = AlpineSpace.S4).semantics {
                        contentDescription = label
                        stateDescription = marking.markSize.toString()
                    },
                )
            }
        }
    }
    val mark = marking.mark ?: return
    BarIcon(Icons.Outlined.DeleteOutline, ImageEditorWords.DELETE, enabled) { marking.delete() }
    var more by remember { mutableStateOf(false) }
    Box {
        BarIcon(Icons.Outlined.MoreVert, ImageEditorWords.MORE, enabled) { more = true }
        DropdownMenu(more, { more = false }) {
            @Composable
            fun item(label: String, icon: ImageVector, can: Boolean = true, danger: Boolean = false, act: () -> Unit) = DropdownMenuItem(
                { Text(label, color = if (danger) alpine.danger else Color.Unspecified) }, { more = false; act() },
                leadingIcon = { Icon(icon, null, tint = if (danger) alpine.danger else androidx.compose.material3.LocalContentColor.current) }, enabled = can,
            )
            if (mark is ImageEditOp.Text) item(ImageEditorWords.EDIT_TEXT, Icons.Outlined.Edit) { marking.selected?.let(marking::editText) }
            item(ImageEditorWords.DUPLICATE, Icons.Outlined.ContentCopy) { marking.duplicate(unit) }
            HorizontalDivider()
            item(ImageEditorWords.FRONT, Icons.Outlined.FlipToFront, marking.canGo(MarkOrder.FRONT)) { marking.go(MarkOrder.FRONT) }
            item(ImageEditorWords.FORWARD, Icons.Outlined.KeyboardArrowUp, marking.canGo(MarkOrder.FORWARD)) { marking.go(MarkOrder.FORWARD) }
            item(ImageEditorWords.BACKWARD, Icons.Outlined.KeyboardArrowDown, marking.canGo(MarkOrder.BACKWARD)) { marking.go(MarkOrder.BACKWARD) }
            item(ImageEditorWords.BACK, Icons.Outlined.FlipToBack, marking.canGo(MarkOrder.BACK)) { marking.go(MarkOrder.BACK) }
            HorizontalDivider()
            item(ImageEditorWords.DELETE, Icons.Outlined.DeleteOutline, danger = true) { marking.delete() }
        }
    }
}

/* A colour as a circle, its edge seen on both themes whatever is inside. */
@Composable
internal fun Swatch(colour: UInt, size: Dp, modifier: Modifier = Modifier) {
    Box(modifier.size(size).background(Color(ImageRender.argb(colour)), CircleShape).border(1.dp, Alpine.colors.field, CircleShape))
}

/* The offered colours, and any other: chosen by eye, or typed as its code. */
@Composable
private fun Colours(marking: ImageMarking) {
    val alpine = Alpine.colors
    val presets = remember { imageEditPresets() }
    val own = marking.colour
    var hex by remember { mutableStateOf(if (presets.any { it.colour == own }) "" else code(own)) }
    val typed = Regex("^#?([0-9a-fA-F]{6})$").find(hex)?.groupValues?.get(1)?.toUInt(16)
    Column(Modifier.width(280.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            for (preset in presets) {
                val on = preset.colour == own
                Box(
                    Modifier.size(48.dp)
                        .selectable(selected = on, role = Role.RadioButton) { hex = ""; marking.pick(preset.colour) }
                        .semantics { contentDescription = preset.name },
                    contentAlignment = Alignment.Center,
                ) {
                    Box(Modifier.size(40.dp).then(if (on) Modifier.border(2.dp, alpine.ink, CircleShape) else Modifier))
                    Swatch(preset.colour, 32.dp)
                    if (on) Icon(Icons.Outlined.Check, null, tint = if (light(preset.colour)) Color.Black else Color.White, modifier = Modifier.size(18.dp))
                }
            }
        }
        // A finger's whole way over it is one step, and so is the next.
        ColourPicker(own, { colour -> hex = code(colour); marking.recolour(colour) }, Modifier.padding(top = AlpineSpace.S2).fillMaxWidth(),
            start = marking::beginRun, end = marking::beginRun)
        OutlinedTextField(
            value = hex,
            onValueChange = { next ->
                hex = next.trim()
                Regex("^#?([0-9a-fA-F]{6})$").find(hex)?.let { marking.recolour(it.groupValues[1].toUInt(16)) }
            },
            singleLine = true, label = { Text(ImageEditorWords.CUSTOM_COLOUR) }, placeholder = { Text("#7c5cbf") },
            isError = hex.isNotEmpty() && typed == null,
            leadingIcon = typed?.let { { Swatch(it, 18.dp) } },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

private fun code(colour: UInt) = "#%06x".format(colour.toInt())

/* Whether black is read better than white on it. */
private fun light(colour: UInt): Boolean {
    val (r, g, b) = Triple((colour shr 16 and 255u).toInt(), (colour shr 8 and 255u).toInt(), (colour and 255u).toInt())
    return 0.299 * r + 0.587 * g + 0.114 * b > 150
}
