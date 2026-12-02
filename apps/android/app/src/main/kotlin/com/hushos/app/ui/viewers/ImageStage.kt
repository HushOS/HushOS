package com.hushos.app.ui.viewers

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateRotation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.vector.rememberVectorPainter
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.RotateRight
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageMarking
import com.hushos.app.data.editor.ImageRender
import com.hushos.app.data.editor.isMark
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.SensitiveCopies
import com.hushos.core.EditSpot
import com.hushos.core.ImageEditOp
import com.hushos.core.MarkHandle
import com.hushos.core.MarkMap
import com.hushos.core.imageMarkMap
import com.hushos.core.imageMarkName
import com.hushos.core.imageMarkUpright
import com.hushos.tokens.AlpineSpace
import kotlin.math.atan2
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/*
 * The picture in the image editor with its marks as things to take hold of (docs/editing-design.md, "As built: marks that
 * stay objects"): fitted to the room, a finger's gestures handed to ImageMarking in the finished picture's full-resolution
 * pixels, the selected mark's outline and handles over it. A mark being moved, typed or changed is drawn here by the same code
 * as the save's, between the picture under it and what lies over it (ImageRender.layers), so it keeps up with the finger and
 * keeps its place in the order.
 */

/* Where the picture sits in its room (in pixels of the screen), and how many of them one of its full-resolution pixels takes. */
internal data class Fit(val left: Float, val top: Float, val width: Float, val height: Float, val perFull: Float) {
    fun toFull(at: Offset) = ImageMarking.Spot(((at.x - left) / perFull).toDouble(), ((at.y - top) / perFull).toDouble())
    fun toScreen(x: Double, y: Double) = Offset((left + x * perFull).toFloat(), (top + y * perFull).toFloat())
    fun toScreen(spot: EditSpot) = toScreen(spot.x, spot.y)

    companion object {
        fun of(size: Pair<Int, Int>, room: Size): Fit {
            val per = min(room.width / size.first.coerceAtLeast(1), room.height / size.second.coerceAtLeast(1)).coerceAtLeast(1e-6f)
            val (w, h) = size.first * per to size.second * per
            return Fit((room.width - w) / 2, (room.height - h) / 2, w, h, per)
        }
    }
}

/* How the image a mark is drawn on lies on the finished picture; a text not typed yet stands for one. */
private fun mapOf(marking: ImageMarking, list: List<ImageEditOp>, index: Int): MarkMap? {
    val op = list.getOrNull(index) ?: return null
    val whole = if (op is ImageEditOp.Text && op.text.isEmpty()) list.mapIndexed { at, each -> if (at == index) op.copy(text = ".") else each } else list
    return imageMarkMap(marking.width.toUInt(), marking.height.toUInt(), whole, index.toUInt())
}

@Composable
internal fun ImageStage(edit: ImageEdit, modifier: Modifier) {
    val alpine = Alpine.colors
    val marking = edit.marking
    if (edit.shown == null || marking == null) {
        Box(modifier, contentAlignment = Alignment.Center) { CircularProgressIndicator(color = alpine.primary) }
        return
    }
    val density = LocalDensity.current
    var bottom by remember { mutableFloatStateOf(0f) }
    val ime = WindowInsets.ime.getBottom(density)
    val window = LocalView.current.rootView.height
    BoxWithConstraints(modifier.padding(AlpineSpace.S4).onGloballyPositioned { bottom = it.boundsInWindow().top }) {
        val room = with(density) { Size(maxWidth.toPx(), maxHeight.toPx()) }
        val fit = Fit.of(marking.size, room)
        // The finished picture's pixels in one dp.
        val unit = (density.density / fit.perFull).toDouble()
        LaunchedEffect(unit) { edit.unit = unit }
        val latestFit by rememberUpdatedState(fit)
        val latestUnit by rememberUpdatedState(unit)
        val enabled by rememberUpdatedState(!edit.busy && marking.list.held == null)
        val lift = liftOf(marking, fit, density.density, bottom, if (ime > 0) (window - ime).toFloat() else null)
        val turner = rememberVectorPainter(Icons.AutoMirrored.Outlined.RotateRight)

        Box(Modifier.fillMaxSize().offset { IntOffset(0, -lift.roundToInt()) }) {
            Canvas(
                Modifier.fillMaxSize().semantics { contentDescription = edit.target.name }.markGestures(marking, { enabled }, { latestFit }, { latestUnit }),
            ) {
                picture(edit, marking, fit)
                outline(marking, fit, unit, alpine.primary, handles = enabled) { at ->
                    val side = 18.dp.toPx()
                    translate(at.x - side / 2, at.y - side / 2) { with(turner) { draw(Size(side, side), colorFilter = androidx.compose.ui.graphics.ColorFilter.tint(Color.Black)) } }
                }
            }
            // Not while a finger moves one: each is asked of the core, and nobody is listening then.
            if (enabled && marking.typing == null && marking.live == null) Marks(marking, fit, unit)
            marking.typing?.let { typing -> TextOnPicture(marking, typing, fit) }
        }
    }
}

/*
 * A finger on the picture, in the finished picture's pixels, and two turning the selected mark. Taken away in the middle of a
 * gesture (the screen rebuilt, Crop opened) it leaves nothing of it in the marking, which outlives the screen: the next finger
 * is a new one.
 */
internal fun Modifier.markGestures(marking: ImageMarking, enabled: () -> Boolean, fit: () -> Fit, unit: () -> Double) = pointerInput(marking) {
    awaitEachGesture {
        val down = awaitFirstDown()
        if (!enabled()) return@awaitEachGesture
        marking.pressed(fit().toFull(down.position), unit())
        var turned = 0f
        var turning = false
        var settled = false
        try {
            while (true) {
                val event = awaitPointerEvent()
                val fingers = event.changes.count { it.pressed }
                // Two fingers turn the selected mark, as its handle does.
                if (fingers >= 2 && marking.selected != null) {
                    turned += event.calculateRotation()
                    if (!turning && kotlin.math.abs(turned) > 4f) turning = true
                    if (turning) marking.rotated(turned.toDouble(), unit())
                    event.changes.forEach { it.consume() }
                    continue
                }
                // Every finger up and already taken is the system's or the screen's cancel, never a finger lifted.
                if (fingers == 0 && event.changes.all { it.isConsumed }) break
                if (fingers == 0) {
                    settled = true
                    if (turning) marking.rotationEnded() else marking.released(unit())
                    break
                }
                if (turning) continue
                val change = event.changes.firstOrNull { it.id == down.id } ?: event.changes.first()
                if (change.isConsumed) break
                change.consume()
                marking.dragged(fit().toFull(change.position), unit())
            }
        } finally {
            if (!settled) marking.cancelled()
        }
    }
}

/* The picture with its list played over it, or, while one mark is drawn apart from it, what is under that mark, it, and what is over it. */
private fun DrawScope.picture(edit: ImageEdit, marking: ImageMarking, fit: Fit) {
    val shown = marking.shown
    val preview = edit.shown ?: return
    val target = IntOffset(fit.left.roundToInt(), fit.top.roundToInt())
    val area = IntSize(fit.width.roundToInt().coerceAtLeast(1), fit.height.roundToInt().coerceAtLeast(1))
    fun mark(index: Int) {
        val map = mapOf(marking, shown, index) ?: return
        clipRect(fit.left, fit.top, fit.left + fit.width, fit.top + fit.height) {
            drawIntoCanvas { canvas ->
                val native = canvas.nativeCanvas
                val kept = native.save()
                native.translate(fit.left, fit.top)
                native.scale(fit.perFull, fit.perFull)
                native.concat(ImageRender.matrix(map))
                ImageRender.draw(shown[index], native)
                native.restoreToCount(kept)
            }
        }
    }
    when (val now = marking.drawn(edit.shownFor) { list, index -> edit.layers?.holds(list, index) == true }) {
        is ImageMarking.Drawn.Layered -> edit.layers?.let { layers ->
            drawImage(layers.below, dstOffset = target, dstSize = area)
            mark(now.index)
            layers.above?.let { drawImage(it, dstOffset = target, dstSize = area) }
        }
        is ImageMarking.Drawn.Finished -> {
            drawImage(preview, dstOffset = target, dstSize = area)
            now.then.forEach(::mark)
        }
    }
}

/* The selected mark's outline (an arrow and a box are their own: a line along their stroke would hide its colour) and its handles. */
private fun DrawScope.outline(marking: ImageMarking, fit: Fit, unit: Double, colour: Color, handles: Boolean, turner: DrawScope.(Offset) -> Unit) {
    val index = marking.floating?.index ?: marking.selected ?: return
    val chosen = marking.typing == null && marking.selected == index
    val shape = marking.shape(index, unit, chosen && handles) ?: return
    val op = marking.shown[index]
    if (op !is ImageEditOp.Arrow && op !is ImageEditOp.Box) {
        val path = Path().apply {
            shape.outline.map(fit::toScreen).forEachIndexed { at, point -> if (at == 0) moveTo(point.x, point.y) else lineTo(point.x, point.y) }
            close()
        }
        drawPath(path, Color.White.copy(alpha = 0.9f), style = Stroke(3.dp.toPx()))
        drawPath(path, colour, style = Stroke(1.5.dp.toPx()))
    }
    if (!chosen) return
    for (handle in shape.handles) {
        val at = fit.toScreen(handle.x, handle.y)
        val radius = if (handle.handle == MarkHandle.ROTATE) 13.dp.toPx() else 7.dp.toPx()
        // An arrow's are rings: its head is no larger than one, and shows through.
        if (op is ImageEditOp.Arrow) drawCircle(Color.White, radius - 0.75.dp.toPx(), at, style = Stroke(4.dp.toPx())) else drawCircle(Color.White, radius, at)
        drawCircle(colour, radius - 0.75.dp.toPx(), at, style = Stroke(1.5.dp.toPx()))
        if (handle.handle == MarkHandle.ROTATE) turner(at)
    }
}

/* One node a mark, where it is, for TalkBack: picked by a double tap, moved, opened and taken away by its actions. */
@Composable
private fun Marks(marking: ImageMarking, fit: Fit, unit: Double) {
    val density = LocalDensity.current
    val list = marking.list.operations
    fun Rect.modifier(least: Dp): Modifier = with(density) {
        val (w, h) = max(width, least.toPx()) to max(height, least.toPx())
        Modifier.offset { IntOffset((center.x - w / 2).roundToInt(), (center.y - h / 2).roundToInt()) }.size(w.toDp(), h.toDp())
    }
    for (mark in marking.outlines) {
        val index = mark.index.toInt()
        val op = list[index]
        val points = mark.outline.map(fit::toScreen)
        val box = Rect(points.minOf { it.x }, points.minOf { it.y }, points.maxOf { it.x }, points.maxOf { it.y })
        fun act(what: () -> Unit) = { marking.select(index); what(); true }
        Box(box.modifier(48.dp).semantics {
            contentDescription = imageMarkName(op).orEmpty()
            role = Role.Button
            selected = marking.selected == index
            onClick { marking.select(index); true }
            customActions = listOfNotNull(
                (op as? ImageEditOp.Text)?.let { CustomAccessibilityAction(ImageEditorWords.EDIT_TEXT) { marking.editText(index); true } },
                CustomAccessibilityAction(ImageEditorWords.MOVE_UP, act { marking.nudge(0.0, -10.0, unit) }),
                CustomAccessibilityAction(ImageEditorWords.MOVE_DOWN, act { marking.nudge(0.0, 10.0, unit) }),
                CustomAccessibilityAction(ImageEditorWords.MOVE_LEFT, act { marking.nudge(-10.0, 0.0, unit) }),
                CustomAccessibilityAction(ImageEditorWords.MOVE_RIGHT, act { marking.nudge(10.0, 0.0, unit) }),
                CustomAccessibilityAction(ImageEditorWords.DELETE, act { marking.delete() }),
            )
        })
    }
    val chosen = marking.selected ?: return
    val angle = marking.angle ?: return
    val handle = marking.shape(chosen, unit, handles = true)?.handles?.firstOrNull { it.handle == MarkHandle.ROTATE } ?: return
    val at = fit.toScreen(handle.x, handle.y)
    Box(Rect(at, 1f).modifier(48.dp).semantics {
        contentDescription = ImageEditorWords.ROTATE
        stateDescription = "${if (angle % 1.0 == 0.0) angle.toInt().toString() else angle.toString()}°"
        progressBarRangeInfo = ProgressBarRangeInfo(angle.toFloat(), 0f..360f, 23)
        setProgress { to -> marking.turn(if (to > angle) 15 else -15); true }
    })
}

/* The longest side, in pixels, the field of a text is laid out at. */
private const val MOST_LAID_OUT = 8_000.0

/*
 * A text typed where it is on the picture. The field holds the caret, the selection and whatever an input method composes; its
 * own letters are clear, since the picture under it draws the text as it is typed, in the font, size, colour and place the save
 * gives it. So it lies exactly over the text, turned or mirrored as the text and the picture are. Return is a line break.
 */
@Composable
private fun TextOnPicture(marking: ImageMarking, typing: ImageMarking.Typing, fit: Fit) {
    val op = typing.operation
    val map = mapOf(marking, marking.shown, typing.index) ?: return
    val own = imageMarkUpright(op)
    // From the text's own upright pixels to the finished picture's.
    val a = map.a * own.a + map.c * own.b
    val b = map.b * own.a + map.d * own.b
    val c = map.a * own.c + map.c * own.d
    val d = map.b * own.c + map.d * own.d
    val (ox, oy) = own.a * op.x + own.c * op.y + own.e to own.b * op.x + own.d * op.y + own.f
    val mirrored = a * d - b * c < 0
    val side = if (mirrored) -1 else 1
    val turn = Math.toDegrees(atan2(b * side, a * side)).toFloat()
    val density = LocalDensity.current
    val onScreen = op.size.toDouble() * hypot(a, b) * fit.perFull
    // A line is as long as it is, past the edges of the screen too; one past what a layout can measure is laid out smaller and brought up.
    val longest = max(ImageRender.textWidth(op) / op.size.toDouble() * onScreen, onScreen * (1 + op.text.count { it == '\n' } * ImageEditing.LINE_HEIGHT))
    val up = max(1.0, longest / MOST_LAID_OUT).toFloat()
    val size = (onScreen / up).toFloat()
    val step = size * ImageEditing.LINE_HEIGHT.toFloat()
    // Where a line of the field has its baseline (the letters centred in its height), and where the picture has it.
    val metrics = remember(size) { android.graphics.Paint().apply { typeface = ImageRender.bold; textSize = size }.fontMetrics }
    val above = (step - (metrics.descent - metrics.ascent)) / 2 - metrics.ascent - ImageRender.baseline(size)
    val start = fit.toScreen(map.a * ox + map.c * oy + map.e, map.b * ox + map.d * oy + map.f)
    val wide = with(density) { ((ImageRender.textWidth(op) / op.size.toDouble()).toFloat() * size + size * 2).toDp() }
    val focus = remember { FocusRequester() }
    // The field's selection is its own; its text is the marking's, as it is kept.
    var value by remember(typing.index) { mutableStateOf(TextFieldValue(op.text, TextRange(op.text.length))) }
    val field = if (value.text == op.text) value else value.copy(text = op.text, selection = TextRange(min(value.selection.end, op.text.length)))
    LaunchedEffect(typing.index) { focus.requestFocus() }
    // No suggestions and no keyboard learning, as the text editor's fields: what is written on a photo stays out of it.
    EditorInput {
        SensitiveCopies {
            BasicTextField(
                field,
                { next ->
                    value = next
                    marking.typed(next.text)
                },
                textStyle = with(density) {
                    TextStyle(color = Color.Transparent, fontSize = size.toSp(), lineHeight = step.toSp(), fontFamily = FontFamily.SansSerif, fontWeight = FontWeight.Bold,
                        platformStyle = androidx.compose.ui.text.PlatformTextStyle(includeFontPadding = false),
                        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None))
                },
                cursorBrush = SolidColor(Color(ImageRender.argb(op.colour))),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, autoCorrectEnabled = false, imeAction = ImeAction.Default),
                modifier = Modifier
                    .graphicsLayer {
                        transformOrigin = TransformOrigin(0f, 0f)
                        scaleX = side * up
                        scaleY = up
                        rotationZ = turn
                        translationX = start.x
                        translationY = start.y
                    }
                    .offset { IntOffset(0, -above.roundToInt()) }
                    // As wide and as tall as it is, whatever the stage: a line wraps only where it is broken, as it is drawn.
                    .wrapContentSize(Alignment.TopStart, unbounded = true)
                    .width(wide)
                    .focusRequester(focus)
                    .semantics { contentDescription = ImageEditorWords.TEXT },
            )
        }
    }
}

/* How far the picture goes up (in pixels) so the end of what is typed stays over the keyboard, whose top is at `keyboard` in the window. */
private fun liftOf(marking: ImageMarking, fit: Fit, density: Float, stageTop: Float, keyboard: Float?): Float {
    val typing = marking.typing ?: return 0f
    if (keyboard == null) return 0f
    val op = typing.operation
    val map = mapOf(marking, marking.shown, typing.index) ?: return 0f
    val own = imageMarkUpright(op)
    val (x, y) = op.x.toDouble() to op.y + op.size.toDouble() * (1 + op.text.count { it == '\n' } * ImageEditing.LINE_HEIGHT)
    val (ix, iy) = own.a * x + own.c * y + own.e to own.b * x + own.d * y + own.f
    val end = fit.toScreen(map.a * ix + map.c * iy + map.e, map.b * ix + map.d * iy + map.f)
    // Never so far that the line itself leaves at the top.
    return max(0f, min(stageTop + end.y + 24 * density - keyboard, end.y - 40 * density))
}
