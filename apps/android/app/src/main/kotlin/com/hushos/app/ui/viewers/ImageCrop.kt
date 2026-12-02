package com.hushos.app.ui.viewers

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.isShiftPressed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.hushos.app.data.editor.ImageCropping
import com.hushos.app.ui.Alpine
import com.hushos.core.CropPick
import com.hushos.core.MarkHandle
import com.hushos.tokens.AlpineSpace
import kotlin.math.roundToInt
import kotlinx.coroutines.delay

/*
 * Choosing a crop in the image editor (docs/editing-design.md, "As built: a crop's shape"): the box over the picture with a
 * handle at each corner, and in the row under it the ratios, Custom's two numbers while it is picked, Cancel and Apply.
 */
@Composable
internal fun CropStage(edit: ImageEdit, crop: ImageCropping, modifier: Modifier) {
    val alpine = Alpine.colors
    val image = edit.shown
    /*
     * A keyboard's Shift, from its key alone with the finger still: the window hears keys only while something in it has the
     * focus, so the picture has it while the box is free (nothing else then wants them). Gone with the window's focus.
     */
    val window = LocalWindowInfo.current
    val keys = remember { FocusRequester() }
    val free = crop.now.pick == CropPick.FREE
    LaunchedEffect(crop, window) { snapshotFlow { window.isWindowFocused && window.keyboardModifiers.isShiftPressed }.collect(crop::shift) }
    val focus = LocalFocusManager.current
    BoxWithConstraints(modifier.padding(AlpineSpace.S4), contentAlignment = Alignment.Center) {
        if (image == null) {
            CircularProgressIndicator(color = alpine.primary)
            return@BoxWithConstraints
        }
        val density = LocalDensity.current
        val fit = Fit.of(edit.size.width to edit.size.height, with(density) { Size(maxWidth.toPx(), maxHeight.toPx()) })
        val reach = with(density) { 28.dp.toPx() }
        // The box's corners on screen, clockwise from the top left.
        fun corners() = crop.now.area.run {
            val (left, top) = left.toDouble() to top.toDouble()
            val (right, bottom) = left + width.toDouble() to top + height.toDouble()
            listOf(left to top, right to top, right to bottom, left to bottom).map { (x, y) -> fit.toScreen(x, y) }
        }
        LaunchedEffect(crop, free) { if (free) keys.requestFocus() }
        val gestures = Modifier.pointerInput(crop) {
            // A finger says it too, whoever has the focus.
            awaitPointerEventScope { while (true) crop.shift(awaitPointerEvent(PointerEventPass.Initial).keyboardModifiers.isShiftPressed) }
        }.pointerInput(crop, fit) {
            detectDragGestures(
                orientationLock = null,
                // Where the finger came down, not where it had got to by the first frame after: a quick one would miss its corner.
                onDragStart = { down, _, _ ->
                    val at = down.position
                    val corners = corners()
                    val nearest = corners.indices.minBy { (corners[it] - at).getDistance() }
                    val handle = when {
                        (corners[nearest] - at).getDistance() < reach -> CORNERS[nearest]
                        at.x in corners[0].x..corners[2].x && at.y in corners[0].y..corners[2].y -> MarkHandle.MOVE
                        else -> null
                    }
                    val from = fit.toFull(at)
                    handle?.let { crop.grab(it, from.x, from.y) }
                },
                // The keyboard not before: the picture moves down as it goes, and would from under the finger.
                onDragEnd = { crop.release(); if (crop.now.pick == CropPick.CUSTOM) focus.clearFocus() },
                onDragCancel = crop::release,
                onDrag = { change, _ ->
                    change.consume()
                    val to = fit.toFull(change.position)
                    crop.drag(to.x, to.y)
                },
            )
        }
        Canvas(Modifier.fillMaxSize().focusRequester(keys).focusable().then(gestures).semantics { contentDescription = edit.target.name }) {
            drawImage(image, dstOffset = IntOffset(fit.left.roundToInt(), fit.top.roundToInt()),
                dstSize = IntSize(fit.width.roundToInt().coerceAtLeast(1), fit.height.roundToInt().coerceAtLeast(1)))
            val corners = corners()
            val (tl, _, br) = corners
            val shade = Color.Black.copy(alpha = 0.5f)
            drawRect(shade, Offset(fit.left, fit.top), Size(fit.width, tl.y - fit.top))
            drawRect(shade, Offset(fit.left, br.y), Size(fit.width, fit.top + fit.height - br.y))
            drawRect(shade, Offset(fit.left, tl.y), Size(tl.x - fit.left, br.y - tl.y))
            drawRect(shade, Offset(br.x, tl.y), Size(fit.left + fit.width - br.x, br.y - tl.y))
            drawRect(Color.White, tl, Size(br.x - tl.x, br.y - tl.y), style = Stroke(2.dp.toPx()))
            for (corner in corners) drawCircle(Color.White, 8.dp.toPx(), corner)
        }
        // A corner at the picture's side is where the system's Back begins: there the finger is the box's.
        Box(Modifier.fillMaxSize()) {
            for (at in corners()) Box(Modifier.offset { IntOffset((at.x - reach).roundToInt(), (at.y - reach).roundToInt()) }.size(56.dp).systemGestureExclusion())
        }
    }
}

private val CORNERS = listOf(MarkHandle.NORTH_WEST, MarkHandle.NORTH_EAST, MarkHandle.SOUTH_EAST, MarkHandle.SOUTH_WEST)

private val PICKS = listOf(
    CropPick.FREE to ImageEditorWords.FREE, CropPick.SQUARE to ImageEditorWords.SQUARE, CropPick.FOUR_THREE to "4:3", CropPick.THREE_TWO to "3:2",
    CropPick.SIXTEEN_NINE to "16:9", CropPick.CUSTOM to ImageEditorWords.CUSTOM,
)

/* The ratios and Custom's numbers scroll; Cancel and Apply stay in reach. */
@Composable
internal fun RowScope.CropBar(crop: ImageCropping, cancel: () -> Unit, apply: () -> Unit) {
    val scroll = rememberScrollState()
    val custom = crop.now.pick == CropPick.CUSTOM
    // The numbers are at the row's end: brought in as they appear.
    LaunchedEffect(custom, scroll.maxValue) { if (custom) scroll.animateScrollTo(scroll.maxValue) }
    Row(Modifier.weight(1f).horizontalScroll(scroll), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        for ((pick, name) in PICKS) FilterChip(selected = crop.now.pick == pick, onClick = { crop.pick(pick) }, label = { Text(name) })
        if (custom) {
            Number(ImageEditorWords.WIDTH, crop.now.across, crop.now.acrossWrong) { crop.type(across = it) }
            Text(":", color = Alpine.colors.inkMuted)
            Number(ImageEditorWords.HEIGHT, crop.now.down, crop.now.downWrong) { crop.type(down = it) }
            BarIcon(Icons.Outlined.SwapHoriz, ImageEditorWords.SWAP) { crop.swap() }
        }
    }
    TextButton(onClick = cancel) { Text(EditorWords.CANCEL) }
    TextButton(onClick = apply) { Text(ImageEditorWords.APPLY) }
}

@Composable
private fun Number(name: String, text: String, wrong: Boolean, set: (String) -> Unit) {
    val alpine = Alpine.colors
    val focus = LocalFocusManager.current
    var value by remember { mutableStateOf(TextFieldValue(text)) }
    var focused by remember { mutableStateOf(false) }
    val field = if (value.text == text) value else TextFieldValue(text, TextRange(text.length))
    // Another number is typed over the one there, not into it: once the tap has put its caret.
    LaunchedEffect(focused) {
        if (!focused) return@LaunchedEffect
        delay(60)
        value = TextFieldValue(text, TextRange(0, text.length))
    }
    BasicTextField(
        field, { next -> if (next.text.length <= 10) { value = next; set(next.text) } }, singleLine = true,
        textStyle = MaterialTheme.typography.bodyLarge.copy(color = alpine.ink, textAlign = TextAlign.Center),
        cursorBrush = SolidColor(alpine.primary),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }),
        modifier = Modifier.onFocusChanged { focused = it.isFocused }.semantics {
            contentDescription = name
            if (wrong) error(name)
        },
        decorationBox = { field ->
            Box(Modifier.size(64.dp, 44.dp).border(if (wrong) 2.dp else 1.dp, if (wrong) alpine.danger else alpine.field, remember { RoundedCornerShape(8.dp) })
                .padding(horizontal = AlpineSpace.S1), contentAlignment = Alignment.Center) { field() }
        },
    )
}
