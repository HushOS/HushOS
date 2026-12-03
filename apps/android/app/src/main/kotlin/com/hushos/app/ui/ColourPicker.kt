package com.hushos.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import com.hushos.tokens.AlpineSpace
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/* A 24-bit colour as the picker moves through it: its hue in degrees, its saturation and brightness from 0 to 1. */
internal data class Hsv(val hue: Float, val saturation: Float, val brightness: Float) {
    val colour: UInt get() {
        val chroma = brightness * saturation
        val side = chroma * (1 - abs(hue / 60 % 2 - 1))
        val (r, g, b) = when ((hue / 60).toInt()) {
            0 -> Triple(chroma, side, 0f)
            1 -> Triple(side, chroma, 0f)
            2 -> Triple(0f, chroma, side)
            3 -> Triple(0f, side, chroma)
            4 -> Triple(side, 0f, chroma)
            else -> Triple(chroma, 0f, side)
        }
        fun byte(part: Float) = ((part + brightness - chroma) * 255).roundToInt().coerceIn(0, 255).toUInt()
        return byte(r) shl 16 or (byte(g) shl 8) or byte(b)
    }

    companion object {
        /* A grey has no hue, and black no saturation either: `near`'s stay, so the knobs don't jump as a colour is dragged through one. */
        fun of(colour: UInt, near: Hsv? = null): Hsv {
            val (r, g, b) = listOf(16, 8, 0).map { (colour shr it and 255u).toInt() / 255f }
            val (most, least) = max(r, max(g, b)) to min(r, min(g, b))
            val spread = most - least
            if (spread == 0f) return Hsv(near?.hue ?: 0f, if (most == 0f) near?.saturation ?: 0f else 0f, most)
            val sixth = when (most) {
                r -> ((g - b) / spread + 6) % 6
                g -> (b - r) / spread + 2
                else -> (r - g) / spread + 4
            }
            return Hsv(sixth * 60, spread / most, most)
        }
    }
}

internal object ColourWords {
    const val AREA = "Saturation and brightness"
    const val HUE = "Hue"
    const val MORE_SATURATION = "More saturation"
    const val LESS_SATURATION = "Less saturation"
    fun area(at: Hsv) = "${percent(at.saturation)}% saturation, ${percent(at.brightness)}% brightness"
    private fun percent(part: Float) = (part * 100).roundToInt()
}

/* A key's or TalkBack's step, a fiftieth of the way along (a tenth with Shift): the web's (tag-colour.tsx). */
private const val STEP = 0.02f
private const val LONG_STEP = 0.1f
private const val HUES = 359.99f

/*
 * Any colour, chosen by eye: an area of saturation across and brightness up, and a strip of hues under it, as on the web.
 * `pick`: every colour on the way, the last one the chosen one; `start` and `end`: a finger came down, and left.
 */
@Composable
fun ColourPicker(colour: UInt, pick: (UInt) -> Unit, modifier: Modifier = Modifier, start: () -> Unit = {}, end: () -> Unit = {}) {
    var last by remember { mutableStateOf(Hsv.of(colour)) }
    // Where the knobs were left, unless the colour was changed elsewhere (a preset, the code).
    val now = if (last.colour == colour) last else Hsv.of(colour, last)
    val latest by rememberUpdatedState(now)
    fun to(next: Hsv) {
        last = next
        pick(next.colour)
    }
    fun saturate(by: Float) = to(latest.copy(saturation = (latest.saturation + by).coerceIn(0f, 1f)))
    fun brighten(by: Float) = to(latest.copy(brightness = (latest.brightness + by).coerceIn(0f, 1f)))
    fun turn(by: Float) = to(latest.copy(hue = ((latest.hue + by * 360) % 360 + 360) % 360))

    Column(modifier) {
        Surface(
            Modifier.fillMaxWidth().height(128.dp)
                .semantics {
                    contentDescription = ColourWords.AREA
                    stateDescription = ColourWords.area(now)
                    progressBarRangeInfo = ProgressBarRangeInfo(now.brightness * 100, 0f..100f, 49)
                    setProgress { to(latest.copy(brightness = (it / 100).coerceIn(0f, 1f))); true }
                    customActions = listOf(
                        CustomAccessibilityAction(ColourWords.MORE_SATURATION) { saturate(STEP); true },
                        CustomAccessibilityAction(ColourWords.LESS_SATURATION) { saturate(-STEP); true },
                    )
                },
            start, end,
            at = { x, y -> to(latest.copy(saturation = x, brightness = 1 - y)) },
            step = { across, up -> if (across != 0f) saturate(across) else brighten(up) },
        ) { focused ->
            val corner = CornerRadius(8.dp.toPx())
            drawRoundRect(Brush.horizontalGradient(listOf(Color.White, Color(now.copy(saturation = 1f, brightness = 1f).argb))), cornerRadius = corner)
            drawRoundRect(Brush.verticalGradient(listOf(Color.Transparent, Color.Black)), cornerRadius = corner)
            knob(Offset(now.saturation * size.width, (1 - now.brightness) * size.height), Color(now.argb), focused)
        }
        // The strip is thin, and as tall to a finger as any control.
        Surface(
            Modifier.fillMaxWidth().height(48.dp)
                .semantics {
                    contentDescription = ColourWords.HUE
                    stateDescription = "${now.hue.roundToInt()}°"
                    progressBarRangeInfo = ProgressBarRangeInfo(now.hue, 0f..360f, 49)
                    setProgress { to(latest.copy(hue = it.coerceIn(0f, HUES))); true }
                },
            start, end,
            at = { x, _ -> to(latest.copy(hue = x * HUES)) },
            step = { across, up -> turn(if (across != 0f) across else up) },
        ) { focused ->
            val tall = 12.dp.toPx()
            drawRoundRect(Brush.horizontalGradient(List(7) { Color(Hsv(it % 6 * 60f, 1f, 1f).argb) }), Offset(0f, (size.height - tall) / 2), Size(size.width, tall),
                CornerRadius(tall / 2))
            knob(Offset(now.hue / HUES * size.width, size.height / 2), Color(now.copy(saturation = 1f, brightness = 1f).argb), focused)
        }
    }
}

private val Hsv.argb get() = 0xFF000000.toInt() or colour.toInt()

/* A knob in its colour, seen on any: white round it, and a hairline round that. */
private fun DrawScope.knob(at: Offset, colour: Color, focused: Boolean) {
    val radius = (if (focused) 11.dp else 9.dp).toPx()
    val held = Offset(at.x.coerceIn(radius, max(radius, size.width - radius)), at.y.coerceIn(radius, max(radius, size.height - radius)))
    drawCircle(Color.Black.copy(alpha = 0.35f), radius + 1.dp.toPx(), held, style = Stroke(1.dp.toPx()))
    drawCircle(colour, radius, held)
    drawCircle(Color.White, radius - 1.dp.toPx(), held, style = Stroke(2.dp.toPx()))
}

/* A press anywhere sets it, a drag goes on setting it, past its edges too; the arrow keys step it. `at`: 0 to 1 across and down. */
@Composable
private fun Surface(modifier: Modifier, start: () -> Unit, end: () -> Unit, at: (Float, Float) -> Unit, step: (across: Float, up: Float) -> Unit,
                    draw: DrawScope.(focused: Boolean) -> Unit) {
    val (began, ended) = rememberUpdatedState(start) to rememberUpdatedState(end)
    val (set, go) = rememberUpdatedState(at) to rememberUpdatedState(step)
    var focused by remember { mutableStateOf(false) }
    Canvas(
        modifier.pointerInput(Unit) {
            awaitEachGesture {
                val down = awaitFirstDown()
                down.consume()
                began.value()
                fun to(point: Offset) = set.value((point.x / size.width).coerceIn(0f, 1f), (point.y / size.height).coerceIn(0f, 1f))
                try {
                    to(down.position)
                    while (true) {
                        val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                        if (!change.pressed) break
                        // Its own: the menu round it doesn't scroll away under the finger.
                        change.consume()
                        to(change.position)
                    }
                } finally {
                    ended.value()
                }
            }
        }.onFocusChanged { focused = it.isFocused }.onKeyEvent { event ->
            if (event.type != KeyEventType.KeyDown) return@onKeyEvent false
            val by = if (event.isShiftPressed) LONG_STEP else STEP
            when (event.key) {
                Key.DirectionRight -> go.value(by, 0f)
                Key.DirectionLeft -> go.value(-by, 0f)
                Key.DirectionUp -> go.value(0f, by)
                Key.DirectionDown -> go.value(0f, -by)
                else -> return@onKeyEvent false
            }
            true
        }.focusable(),
    ) { draw(focused) }
}
