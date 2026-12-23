package com.hushos.app.ui.account

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.hushos.app.data.account.StepDraft
import com.hushos.app.ui.Alpine
import com.hushos.tokens.AlpineSpace
import kotlin.math.PI
import kotlin.math.sin

/*
 * Six cells over one field, for a code that is all digits: the email's at sign-up, the authenticator app's. The keyboard
 * offers the code, a paste keeps its digits, and TalkBack meets a single field. The field's own text is see-through,
 * never left out, or none of that would reach it. The caller holds the code, keeps the digits of what is typed (`onType`)
 * and decides whether the sixth sends it. What was `wrong` is the caller's to write beneath; each one more in `refusals`
 * shakes the cells and takes the cursor back.
 */
@Composable
internal fun CodeCells(
    label: String, code: String, onType: (String) -> Unit, onGo: () -> Unit = {}, wrong: String = "", refusals: Int = 0,
    checking: Boolean = false, right: Boolean = false, focus: Boolean = false,
) {
    val alpine = Alpine.colors
    val haptics = LocalHapticFeedback.current
    val requester = remember { FocusRequester() }
    var focused by remember { mutableStateOf(false) }
    // Side to side and back, once a refusal; only for those said while this page is up.
    val shake = remember { Animatable(0f) }
    var shaken by remember { mutableStateOf(refusals) }
    if (focus) LaunchedEffect(Unit) { runCatching { requester.requestFocus() } }
    LaunchedEffect(refusals) {
        if (refusals == shaken) return@LaunchedEffect
        shaken = refusals
        runCatching { requester.requestFocus() }
        haptics.performHapticFeedback(HapticFeedbackType.Reject)
        shake.snapTo(0f)
        shake.animateTo(1f, tween(360, easing = LinearEasing))
    }
    LaunchedEffect(right) { if (right) haptics.performHapticFeedback(HapticFeedbackType.Confirm) }
    val settled by animateFloatAsState(if (right) 1.04f else 1f, tween(260), label = "right")
    BasicTextField(
        // The cursor is always after the last digit: the cells show no other place for it.
        TextFieldValue(code, TextRange(code.length)), { onType(it.text) },
        textStyle = TextStyle(color = Color.Transparent), cursorBrush = SolidColor(Color.Transparent), singleLine = true,
        // Digits, but no password: the number keyboard that offers a code, not the one that hides what is typed.
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Go), keyboardActions = KeyboardActions(onGo = { onGo() }),
        modifier = Modifier.fillMaxWidth().focusRequester(requester).onFocusChanged { focused = it.isFocused }
            .graphicsLayer { translationX = (sin(shake.value * PI * 6) * 8).toFloat() * density }
            .semantics {
                contentType = ContentType.SmsOtpCode
                contentDescription = label
                if (checking) stateDescription = "Checking the code"
                if (wrong.isNotEmpty()) error(wrong)
                liveRegion = LiveRegionMode.Polite
            },
        decorationBox = { inner ->
            Box {
                Row(Modifier.fillMaxWidth().alpha(if (checking && !right) 0.6f else 1f).clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    for (at in 0 until StepDraft.CODE_DIGITS) {
                        val next = focused && !checking && at == code.length.coerceAtMost(StepDraft.CODE_DIGITS - 1)
                        val edge = when { right -> alpine.success; wrong.isNotEmpty() -> alpine.danger; next -> alpine.primary; else -> alpine.field }
                        Box(
                            Modifier.weight(1f).heightIn(min = 58.dp).scale(settled).background(alpine.surface, RoundedCornerShape(8.dp))
                                .border(if (next || right) 2.dp else 1.dp, edge, RoundedCornerShape(8.dp)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(code.getOrNull(at)?.toString().orEmpty(), color = if (right) alpine.success else alpine.ink, maxLines = 1, textAlign = TextAlign.Center,
                                style = MaterialTheme.typography.headlineSmall.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold))
                        }
                    }
                }
                Box(Modifier.matchParentSize(), contentAlignment = Alignment.CenterStart) { inner() }
            }
        },
    )
}
