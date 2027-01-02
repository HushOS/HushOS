package com.hushos.app.ui

import androidx.compose.runtime.setValue
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.ripple.RippleAlpha
import androidx.compose.material3.Button as MaterialButton
import androidx.compose.material3.ButtonColors
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalRippleConfiguration
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.RippleConfiguration
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.em
import com.hushos.app.data.account.SessionUser
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.tagColour
import com.hushos.tokens.AlpineRadius
import com.hushos.tokens.AlpineSpace
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.platform.LocalSoftwareKeyboardController

/*
 * The furniture Home and Files share, as the board draws it: the search bar, the
 * avatar, chips, subheaders, banners, the paste bar, empty and loading states.
 */

/* A raised surface: a shadow in light and dark, none in high contrast, where the edge turns solid instead. */
@Composable
fun Modifier.raised(shape: Shape, elevation: Dp = 3.dp): Modifier {
    val alpine = Alpine.colors
    return (if (alpine.high) this else this.shadow(elevation, shape, clip = false)).border(1.dp, alpine.edge, shape)
}

/* A little ink, for a quiet button and for every button that is off. The dark has more, so that on black it doesn't look like one of the cards. */
private val AlpineColors.quiet: Color get() = ink.copy(alpha = if (dark) 0.2f else 0.07f)

/* The words of a button that is off: the muted ink, a little lighter in the dark, as on the iPhone, so they can be read on that fill. */
private val AlpineColors.offInk: Color get() = if (dark && !high) Color(0xFFA6AAB4) else inkMuted

/* The filled button, blue unless `colors` says otherwise. Material's, but off it keeps its shape and its words can be read, whatever its colour was. */
@Composable
fun Button(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, colors: ButtonColors = ButtonDefaults.buttonColors(), content: @Composable RowScope.() -> Unit) {
    val alpine = Alpine.colors
    MaterialButton(onClick, modifier, enabled, colors = colors.copy(disabledContainerColor = alpine.quiet, disabledContentColor = alpine.offInk), content = content)
}

/*
 * The second action beside the blue button, or a page's only quiet one: ink words on a little ink, as the iPhone's
 * SecondaryCapsuleStyle. The fill lies over what is beneath, so it shows on the ground and on a card alike; in high
 * contrast, where so little hardly shows, the field's edge marks it. `danger`: no fill, its words and edge are the danger colour.
 * Off, either looks as any button that is off; in high contrast its edge fades.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SecondButton(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, danger: Boolean = false, content: @Composable RowScope.() -> Unit) {
    val alpine = Alpine.colors
    val words = if (danger) alpine.danger else alpine.ink
    val edge = if (danger) alpine.danger else if (alpine.high) alpine.field else null
    // A press makes 7% 12% and 20% 26%.
    val pressed = if (alpine.dark) 0.075f else 0.054f
    val press = if (danger) RippleConfiguration() else RippleConfiguration(words, RippleAlpha(draggedAlpha = pressed, focusedAlpha = 0.1f, hoveredAlpha = pressed, pressedAlpha = pressed))
    CompositionLocalProvider(LocalRippleConfiguration provides press) {
        MaterialButton(
            onClick, modifier, enabled, shape = ButtonDefaults.outlinedShape, elevation = null,
            colors = ButtonDefaults.buttonColors(
                containerColor = if (danger) Color.Transparent else alpine.quiet, contentColor = words,
                disabledContainerColor = alpine.quiet, disabledContentColor = alpine.offInk,
            ),
            border = if (enabled) edge?.let { BorderStroke(1.dp, it) } else if (alpine.high) BorderStroke(1.dp, alpine.field.copy(alpha = 0.5f)) else null,
        ) { ProvideTextStyle(LocalTextStyle.current.copy(fontWeight = FontWeight.SemiBold)) { content() } }
    }
}

/* How tall the app's fields are (Home's search pill, the field in a folder) and the button that sits beside one. */
val FieldHeight = 56.dp

/*
 * The app's text field: filled, fully round, no underline, a placeholder rather than a floating label, as Home's
 * search and a folder's search are. It is the surface, white in the light, so it stands off the ground; on a sheet,
 * which is the surface itself, pass the quiet `fill`. In high contrast a fill alone hardly shows, so the field's
 * outline marks it. A button beside it takes Modifier.height(FieldHeight) so the two line up on one row.
 */
@Composable
fun PillField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    leadingIcon: (@Composable () -> Unit)? = null,
    trailingIcon: (@Composable () -> Unit)? = null,
    keyboardOptions: androidx.compose.foundation.text.KeyboardOptions = androidx.compose.foundation.text.KeyboardOptions.Default,
    keyboardActions: androidx.compose.foundation.text.KeyboardActions = androidx.compose.foundation.text.KeyboardActions.Default,
    fill: Color = Alpine.colors.surface,
) {
    val alpine = Alpine.colors
    androidx.compose.material3.TextField(
        value = value, onValueChange = onValueChange, singleLine = true,
        placeholder = { Text(placeholder, maxLines = 1) },
        leadingIcon = leadingIcon, trailingIcon = trailingIcon,
        keyboardOptions = keyboardOptions, keyboardActions = keyboardActions,
        shape = CircleShape,
        colors = androidx.compose.material3.TextFieldDefaults.colors(
            focusedContainerColor = fill, unfocusedContainerColor = fill, disabledContainerColor = fill,
            focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, disabledIndicatorColor = Color.Transparent,
            unfocusedPlaceholderColor = alpine.inkMuted, focusedPlaceholderColor = alpine.inkMuted,
        ),
        modifier = modifier.heightIn(min = FieldHeight).then(if (alpine.high) Modifier.border(1.dp, alpine.field, CircleShape) else Modifier),
    )
}

/*
 * The field of a dialog that renames: it opens with the keyboard up and the name selected, a file's (`isFile`) without
 * its extension, as on the iPhone. `name` is the name as its owner holds it, and `onName` hears what is typed. The
 * keyboard's tick is the dialog's Save: the same `onSave`, and only where the button could be pressed (`canSave`).
 */
@Composable
fun NameField(
    name: String,
    onName: (String) -> Unit,
    error: String?,
    canSave: Boolean,
    onSave: () -> Unit,
    isFile: Boolean = false,
    enabled: Boolean = true,
    capitalization: KeyboardCapitalization = KeyboardCapitalization.Unspecified,
) {
    // Names stay in memory: saved state is written outside the app.
    var field by retain { mutableStateOf(TextFieldValue(name, TextRange(0, if (isFile) stemLength(name) else name.length))) }
    // The owner's text wins, as with a plain string: it may cut or refuse what was typed.
    var heard by remember(name) { mutableStateOf(name) }
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    OutlinedTextField(
        value = field.copy(text = name),
        onValueChange = { next -> field = next; if (next.text != heard) { heard = next.text; onName(next.text) } },
        modifier = Modifier.focusRequester(focus), singleLine = true, label = { Text("Name") }, enabled = enabled,
        isError = error != null, supportingText = error?.let { { Text(it) } },
        keyboardOptions = KeyboardOptions(capitalization = capitalization, imeAction = ImeAction.Done),
        // Left up, the keyboard covers the list the new name lands in.
        keyboardActions = KeyboardActions(onDone = { if (canSave) { keyboard?.hide(); onSave() } }),
    )
}

/* How much of a file's name comes before its extension: all of ".gitignore", "notes." and "v1.2 draft", as on the iPhone. */
private fun stemLength(name: String): Int {
    val dot = name.lastIndexOf('.')
    return if (dot > 0 && dot < name.lastIndex && ' ' !in name.substring(dot)) dot else name.length
}

/* Home's header: a pill that opens search, white in the light as PillField is. */
@Composable
fun SearchPill(placeholder: String, onClick: () -> Unit, trailing: (@Composable () -> Unit)? = null) {
    val alpine = Alpine.colors
    Row(
        Modifier.padding(horizontal = AlpineSpace.S4).fillMaxWidth().height(FieldHeight).clip(CircleShape).background(alpine.surface)
            // In high contrast the fill alone hardly shows against the ground; the field's outline marks it.
            .then(if (alpine.high) Modifier.border(1.dp, alpine.field, CircleShape) else Modifier)
            .clickable(onClick = onClick, role = Role.Button).padding(start = AlpineSpace.S4, end = AlpineSpace.S1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.Search, null, tint = alpine.ink)
        Text(placeholder, color = alpine.inkMuted, style = MaterialTheme.typography.bodyLarge, maxLines = 1, modifier = Modifier.weight(1f).padding(start = AlpineSpace.S3))
        trailing?.invoke()
    }
}

/*
 * A filter chip: outlined at rest, tint and a check when on. Tint alone never
 * carries the state, so the check is always there when it is selected.
 */
@Composable
fun AlpineChip(label: String, selected: Boolean, onClick: () -> Unit, leading: (@Composable () -> Unit)? = null) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(8.dp)
    Row(
        Modifier.heightIn(min = 32.dp).clip(shape)
            .then(if (selected) Modifier.background(alpine.tint) else Modifier.border(1.dp, alpine.field, shape))
            .clickable(onClick = onClick, role = Role.Checkbox).semantics { this.selected = selected }
            .padding(horizontal = AlpineSpace.S3),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2),
    ) {
        if (selected) Icon(Icons.Outlined.Check, null, tint = alpine.onTint, modifier = Modifier.size(18.dp)) else leading?.invoke()
        Text(label, style = MaterialTheme.typography.labelLarge, color = if (selected) alpine.onTint else alpine.ink, maxLines = 1)
    }
}

/* A tag's colour as a small dot. */
@Composable
fun TagDot(colour: String, size: Dp = 8.dp, dark: Boolean = false) {
    // In the dark a fixed colour lightens so a deep one stays visible, as on iOS; the theme's own
    // colours (blue, ink) and yellow already have a dark value.
    val base = tagColour(colour)
    val shown = if (dark && colour !in setOf("blue", "ink", "yellow")) androidx.compose.ui.graphics.lerp(base, Color.White, 0.35f) else base
    Box(Modifier.size(size).background(shown, CircleShape))
}

/*
 * A section's heading over a list: titleLarge bold in ink, as Home heads its sections. Never a
 * small coloured or muted kicker (DESIGN.md, No eyebrows).
 */
@Composable
fun Subheader(text: String, compact: Boolean = false, action: (@Composable RowScope.() -> Unit)? = null) {
    // Compact: the heading alone with a little room, for Home's stacked sections.
    val size = if (compact) Modifier.padding(top = AlpineSpace.S1, bottom = AlpineSpace.S1) else Modifier.padding(top = AlpineSpace.S4).heightIn(min = 48.dp)
    Row(Modifier.fillMaxWidth().then(size).padding(start = AlpineSpace.S4, end = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
        Text(text, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, color = Alpine.colors.ink, modifier = Modifier.weight(1f).semantics { heading() })
        action?.invoke(this)
    }
}

/* A field's name over the field: titleSmall in ink, sentence case. */
@Composable
fun FieldLabel(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.titleSmall, color = Alpine.colors.ink, modifier = modifier)
}

/* Said wherever a kept copy opens in place of a version this phone hasn't got. */
const val OLDER_COPY = "You’re offline. This is an older version."
/* The same while the app waits for its update, online or not. */
const val OLDER_KEPT = "This is an older version."

/* Kept from today's line, restyled as a quiet strip in the list rather than a bar across the top. */
@Composable
fun OfflineCapsule(modifier: Modifier = Modifier, older: Boolean = false, updateOwed: Boolean = false) {
    val alpine = Alpine.colors
    Row(
        modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S2).fillMaxWidth()
            .background(alpine.ink.copy(alpha = if (alpine.high) 0.1f else 0.06f), RoundedCornerShape(12.dp))
            .padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(if (older && updateOwed) Icons.Outlined.History else Icons.Outlined.CloudOff, null, tint = alpine.inkMuted, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(AlpineSpace.S3))
        Text(if (older) (if (updateOwed) OLDER_KEPT else OLDER_COPY) else "You’re offline. Showing what’s on this phone.", style = MaterialTheme.typography.bodyMedium, color = alpine.ink)
    }
}

/* Who can open everything in a shared folder, said once at its top, with the way to change it. */
@Composable
fun AccessBanner(text: String, onManage: (() -> Unit)?, linked: Boolean = false) {
    val alpine = Alpine.colors
    Row(
        Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S2).fillMaxWidth()
            .background(alpine.card, RoundedCornerShape(AlpineRadius.Card))
            .then(if (alpine.high) Modifier.border(1.dp, alpine.edge, RoundedCornerShape(AlpineRadius.Card)) else Modifier)
            .padding(start = AlpineSpace.S4, end = AlpineSpace.S1, top = AlpineSpace.S2, bottom = AlpineSpace.S2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // A folder anyone with its link can open: the banner's icon is the link, in Hush blue.
        Icon(if (linked) Icons.Outlined.Link else Icons.Outlined.Group, null, tint = alpine.primary, modifier = Modifier.size(20.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = alpine.ink, modifier = Modifier.weight(1f).padding(horizontal = AlpineSpace.S3, vertical = AlpineSpace.S2))
        if (onManage != null) TextButton(onClick = onManage) { Text("Manage") }
    }
}

/* What the clipboard holds, at the bottom of a folder, and why it cannot go here when it cannot. */
@Composable
fun PasteBar(text: String, reason: String?, onPaste: () -> Unit, onClear: () -> Unit, modifier: Modifier = Modifier) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(AlpineRadius.Card)
    Row(
        modifier.padding(horizontal = AlpineSpace.S3, vertical = AlpineSpace.S3).fillMaxWidth().heightIn(min = 64.dp)
            .raised(shape).background(alpine.tint.copy(alpha = if (alpine.high) 1f else 0.4f).compositeOver(alpine.surface), shape)
            .padding(start = AlpineSpace.S4, end = AlpineSpace.S1, top = AlpineSpace.S2, bottom = AlpineSpace.S2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.ContentPaste, null, tint = alpine.inkMuted)
        Column(Modifier.weight(1f).padding(horizontal = AlpineSpace.S3)) {
            Text(text, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = if (reason != null) alpine.inkMuted else alpine.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            reason?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1) }
        }
        if (reason == null) TextButton(onClick = onPaste) { Text("Paste") }
        IconButton(onClick = onClear) { Icon(Icons.Outlined.Close, "Clear clipboard") }
    }
}

/* In a list's place while the server refuses this account's drive (DriveState.unloaded), as in Home's when Recent couldn't be read. */
@Composable
fun UnloadedState(modifier: Modifier = Modifier, again: () -> Unit) = EmptyState("Couldn’t load your files", modifier = modifier) {
    Button(onClick = again) { Text("Try again") }
}

/* An empty, failed or offline state: a short title, one line, and what to do. */
@Composable
fun EmptyState(title: String, body: String? = null, modifier: Modifier = Modifier, actions: (@Composable () -> Unit)? = null) {
    val alpine = Alpine.colors
    // A heading and a line, as the web's empty states: no icon in a tinted circle (no icon tiles).
    Column(modifier.fillMaxWidth().padding(horizontal = 40.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, color = alpine.ink)
        body?.let { Text(it, style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted, textAlign = TextAlign.Center, modifier = Modifier.padding(top = AlpineSpace.S2)) }
        actions?.let { Column(Modifier.padding(top = AlpineSpace.S6).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2), horizontalAlignment = Alignment.CenterHorizontally) { it() } }
    }
}

/* Placeholder rows while a folder loads for the first time. */
@Composable
fun SkeletonRows(rows: Int = 7) {
    val alpine = Alpine.colors
    val pulse by rememberInfiniteTransition(label = "skeleton").animateFloat(0.05f, 0.1f, infiniteRepeatable(tween(700), RepeatMode.Reverse), label = "pulse")
    Column(Modifier.semantics { contentDescription = "Loading" }) {
        repeat(rows) { i ->
            Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(36.dp).background(alpine.ink.copy(alpha = pulse), RoundedCornerShape(8.dp)))
                Column(Modifier.padding(start = AlpineSpace.S4).weight(1f), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    Box(Modifier.fillMaxWidth((70 - (i * 13) % 30) / 100f).height(12.dp).background(alpine.ink.copy(alpha = pulse), CircleShape))
                    Box(Modifier.fillMaxWidth(0.34f).height(10.dp).background(alpine.ink.copy(alpha = pulse * 0.7f), CircleShape))
                }
            }
        }
    }
}

/* The app's current notice, drawn by whatever is on top (a sheet is its own window). */
val LocalNotice = androidx.compose.runtime.compositionLocalOf<@Composable () -> Unit> { {} }

/* How tall the notice and transfer bars at the foot are right now: the + button and the lists' ends move up by it, as Material lifts a FAB over a snackbar. */
val LocalFootBars = androidx.compose.runtime.compositionLocalOf { 0.dp }

/*
 * A modal bottom sheet on the white surface, as the board draws sheets. Inside it
 * Material's `surface` is the sheet's own colour, so rows (ListItem paints itself
 * in `surface`) sit on the sheet rather than banding it with the screen's ground.
 */
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class, androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
fun Sheet(onDismissRequest: () -> Unit, full: Boolean = false, secure: Boolean = false,
          /* Asked before a swipe or a tap outside hides the sheet: true keeps it up (and may ask the person why, as a run's Stop does). */
          stayOpen: (() -> Boolean)? = null,
          content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    val alpine = Alpine.colors
    // Whether the keyboard is up in the sheet's own window, where its fields are: read inside, kept here.
    val keyboard = remember { androidx.compose.runtime.mutableStateOf(false) }
    // Standing half open on a horizontal hinge, the whole sheet (handle, content and the navigation bar's
    // inset) keeps below the fold and opens there at once; with the keyboard up it may rise above it.
    val belowFold = LocalFrame.current.sheetMaxDp
    // No sheet goes under the status bar. Material would let it, and pads its top by as much of the bar as it covers: a sheet
    // that reaches in there then grows as it rises, its resting place moves up with it, and it never comes to rest, so every
    // press only catches it and no row does anything.
    val density = androidx.compose.ui.platform.LocalDensity.current
    val limit = sheetLimit(belowFold, keyboard.value, windowDp().second - with(density) { WindowInsets.safeDrawing.getTop(this).toDp().value })
    // The sheet's own height and its content's, as laid out: what Material adds around the content (the drag
    // handle, the navigation bar's or the keyboard's inset) is the difference, whatever it is on this device.
    // Only measured: a height limit on the sheet itself would reach Material's anchors, which then place a
    // sheet that fills it at the top of the window, above the fold.
    var sheetPx by remember { androidx.compose.runtime.mutableIntStateOf(0) }
    var contentPx by remember { androidx.compose.runtime.mutableIntStateOf(0) }
    val contentMax = sheetContentMax(limit, with(density) { sheetPx.toDp().value }, with(density) { contentPx.toDp().value })
    // `full`: a sheet with its own header and long content opens at full height, not half way.
    val holding = androidx.compose.runtime.rememberUpdatedState(stayOpen)
    // Nor half way over a keyboard that is still up, or leaving: it makes the sheet taller than half the window, and once it
    // is gone there is no half way to rest at, which Material throws on. Settled as the sheet opens.
    val overKeyboard = WindowInsets.isImeVisible || WindowInsets.ime.getBottom(density) > 0
    val opensWhole = remember { overKeyboard }
    val sheetState = androidx.compose.material3.rememberModalBottomSheetState(
        skipPartiallyExpanded = full || opensWhole || belowFold != null,
        confirmValueChange = { value -> value != androidx.compose.material3.SheetValue.Hidden || holding.value?.invoke() != true },
    )
    androidx.compose.material3.ModalBottomSheet(
        onDismissRequest = onDismissRequest, sheetState = sheetState, containerColor = alpine.surface,
        // Dark: a deeper backdrop, so a field behind the sheet's top never reads as a second sheet (owner, 2026-11-01).
        scrimColor = if (alpine.dark) androidx.compose.ui.graphics.Color.Black.copy(alpha = 0.6f) else androidx.compose.material3.BottomSheetDefaults.ScrimColor,
        modifier = Modifier.onSizeChanged { sheetPx = it.height },
        contentWindowInsets = { androidx.compose.material3.BottomSheetDefaults.modalWindowInsets.only(androidx.compose.foundation.layout.WindowInsetsSides.Bottom) },
        // `secure`: a sheet is a window of its own, which `SecureWindow` on the page behind does not reach. One that
        // shows or takes a secret keeps itself out of screenshots, recordings and the recents preview.
        properties = if (secure) androidx.compose.material3.ModalBottomSheetProperties(securePolicy = androidx.compose.ui.window.SecureFlagPolicy.SecureOn)
            else androidx.compose.material3.ModalBottomSheetDefaults.properties,
    ) {
        val open = WindowInsets.isImeVisible
        androidx.compose.runtime.SideEffect { keyboard.value = open }
        val notice = LocalNotice.current
        // Bounded, the content takes what is left below the fold (or the status bar) and scrolls in its own list, as every long sheet does.
        Box(Modifier.heightIn(max = contentMax.dp).onSizeChanged { contentPx = it.height }) {
            MaterialTheme(colorScheme = MaterialTheme.colorScheme.copy(surface = alpine.surface)) {
                Column { content() }
            }
            Box(Modifier.align(Alignment.BottomCenter)) { notice() }
        }
    }
}

/*
 * The one header every destination and folder uses: the title on the left and
 * its actions on the right, on a single row right under the status bar. A tab's
 * title is large; a folder (or any pushed screen) has a back arrow and a smaller
 * title. Never an actions row above the title.
 */
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
fun DestinationBar(
    title: String,
    onBack: (() -> Unit)? = null,
    scrollBehavior: androidx.compose.material3.TopAppBarScrollBehavior? = null,
    /* A small mark before the title: a tag's dot. */
    leading: (@Composable () -> Unit)? = null,
    /* What the page's thing is now, beside its title ("On"). */
    badge: String? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val alpine = Alpine.colors
    androidx.compose.material3.TopAppBar(
        title = {
            Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
                leading?.let { Box(Modifier.padding(end = AlpineSpace.S2)) { it() } }
                Text(
                    title, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    // Bold on a pushed page too, so it holds its own beside a tab's large title.
                    style = if (onBack == null) MaterialTheme.typography.headlineLarge else MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                    modifier = Modifier.weight(1f, fill = false),
                )
                badge?.let { WordBadge(it, good = true, modifier = Modifier.padding(start = AlpineSpace.S2)) }
            }
        },
        navigationIcon = { onBack?.let { IconButton(onClick = it) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back") } } },
        actions = actions,
        scrollBehavior = scrollBehavior,
        // A tab's large title sits about 10dp under the status bar, not centred in a 64dp toolbar. A bar with no title keeps
        // the toolbar's height with or without Back, so the page under it doesn't move when Back goes away.
        expandedHeight = if (onBack == null && title.isNotEmpty()) 52.dp else androidx.compose.material3.TopAppBarDefaults.TopAppBarExpandedHeight,
        // Scrolling (or pulling to refresh) must not tint the bar: the screen stays one colour.
        colors = androidx.compose.material3.TopAppBarDefaults.topAppBarColors(containerColor = alpine.ground, scrolledContainerColor = alpine.ground),
    )
}

/* A word on its soft fill beside a name: "Easiest", or "On" in green (`good`). */
@Composable
fun WordBadge(text: String, modifier: Modifier = Modifier, good: Boolean = false) {
    val alpine = Alpine.colors
    Text(text, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = if (good) alpine.success else alpine.onTint, maxLines = 1,
        modifier = modifier.background(if (good) alpine.successSoft else alpine.tint, androidx.compose.foundation.shape.RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp))
}

/* A page's one way to add: Files' round button, with its words. */
@Composable
fun AddButton(text: String, icon: androidx.compose.ui.graphics.vector.ImageVector, onClick: () -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(16.dp)
    androidx.compose.material3.ExtendedFloatingActionButton(
        onClick = onClick, shape = shape, containerColor = alpine.tint, contentColor = alpine.onTint,
        elevation = if (alpine.high) androidx.compose.material3.FloatingActionButtonDefaults.elevation(0.dp, 0.dp, 0.dp, 0.dp) else androidx.compose.material3.FloatingActionButtonDefaults.elevation(),
        // The name is the icon's: the button hides its text from TalkBack.
        icon = { Icon(icon, text) }, text = { Text(text) },
        modifier = Modifier.padding(bottom = LocalFootBars.current).then(if (alpine.high) Modifier.border(2.dp, alpine.edge, shape) else Modifier),
    )
}

/* A plain meter, as the board draws storage: a rounded track and its filled part, no stop dot, no gap. */
@Composable
fun Meter(fraction: Float, modifier: Modifier = Modifier) {
    val alpine = Alpine.colors
    Box(modifier.fillMaxWidth().height(6.dp).clip(CircleShape).background(alpine.ink.copy(alpha = if (alpine.high) 0.2f else 0.1f))) {
        Box(Modifier.fillMaxWidth(fraction.coerceIn(0f, 1f)).height(6.dp).clip(CircleShape).background(alpine.primary))
    }
}

/*
 * A small icon set into a subtitle (the link, the phone for "kept on this phone"): every one the
 * same size as the text it sits in (so it scales with the font), the same Material outlined
 * stroke, centred on the line, and followed by the same single space.
 */
fun subtitleGlyph(icon: androidx.compose.ui.graphics.vector.ImageVector, tint: Color) = androidx.compose.foundation.text.InlineTextContent(
    androidx.compose.ui.text.Placeholder(1.em, 1.em, androidx.compose.ui.text.PlaceholderVerticalAlign.TextCenter),
) { Icon(icon, null, tint = tint, modifier = Modifier.fillMaxSize()) }

/*
 * A line that may say "Anyone with the link": the text in its usual colour, and the link icon in
 * Hush blue before it. People-only access gets no icon.
 */
@Composable
fun AccessText(
    text: String, linked: Boolean, modifier: Modifier = Modifier,
    color: Color = Alpine.colors.inkMuted, style: androidx.compose.ui.text.TextStyle = MaterialTheme.typography.bodyMedium,
    fontWeight: androidx.compose.ui.text.font.FontWeight? = null, maxLines: Int = 1, textAlign: androidx.compose.ui.text.style.TextAlign? = null,
) {
    val annotated = androidx.compose.ui.text.buildAnnotatedString {
        if (linked) { appendInlineContent("link", "\u200B"); append(" ") }
        append(text)
    }
    Text(annotated, modifier = modifier, style = style, color = color, fontWeight = fontWeight, maxLines = maxLines, textAlign = textAlign,
        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis, inlineContent = mapOf("link" to subtitleGlyph(Icons.Outlined.Link, Alpine.colors.primary)))
}

/*
 * A folder known only by its saved id (after the system restarted the app): found again from the
 * catalogue, then shown; while it is found the screen says it is opening. Gone (trashed, unshared):
 * `onGone`, so the screen goes back rather than showing nothing. In `workspace` only, when given: a
 * family's folder is never another row with its id.
 */
@Composable
fun RestoredFolder(model: DriveViewModel, id: String, workspace: String? = null, onGone: () -> Unit, content: @Composable (com.hushos.app.data.vault.Opened) -> Unit) {
    val known = if (workspace == null) model.item(id) else model.itemIn(workspace, id)
    val found by androidx.compose.runtime.produceState(known, id) { if (value == null) value = model.find(id, workspace) ?: run { onGone(); null } }
    val folder = known ?: found
    if (folder != null) content(folder) else OpeningScreen()
}

/*
 * Loading rows while a folder is found again after a restart. Names are sealed, so none is
 * written to the saved state; the bar says "Opening…" until the folder is known.
 */
@Composable
fun OpeningScreen() {
    Column(Modifier.fillMaxSize()) { DestinationBar("Opening…"); SkeletonRows(6) }
}

/*
 * An item a screen has open (a sheet's target), saved by id only, never its name, and found
 * again from the catalogue after the system restarts the app. Gone by then: nothing is open.
 */
@Composable
fun rememberSavedItem(model: DriveViewModel): androidx.compose.runtime.MutableState<com.hushos.app.data.vault.Opened?> {
    var id by androidx.compose.runtime.saveable.rememberSaveable { androidx.compose.runtime.mutableStateOf<String?>(null) }
    val item = androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf(id?.let { model.item(it) }) }
    androidx.compose.runtime.LaunchedEffect(Unit) {
        val saved = id
        if (item.value == null && saved != null) item.value = model.find(saved)
        androidx.compose.runtime.snapshotFlow { item.value?.id }.collect { id = it }
    }
    return item
}

/*
 * The share sheet for something HushOS hands out (a file, a link, the recovery kit), without
 * Save to HushOS in it: saving HushOS's own file back into HushOS is never what's meant, and a
 * recovery kit must never land in the drive it unlocks.
 */
/* `picked` is told once an app is picked in it. */
fun shareChooser(context: android.content.Context, send: android.content.Intent, title: String, picked: android.content.IntentSender? = null): android.content.Intent =
    android.content.Intent.createChooser(send, title, picked)
        .putExtra(android.content.Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(android.content.ComponentName(context, com.hushos.app.ShareActivity::class.java)))

/*
 * A page of the signed-in server's website (privacy policy, terms, help), in a Custom Tab over the
 * app, or the browser when no browser offers one.
 */
fun openWebPage(context: android.content.Context, url: String) {
    val uri = android.net.Uri.parse(url)
    runCatching { androidx.browser.customtabs.CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(context, uri) }
        .recoverCatching { context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, uri).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

/* The server's own privacy policy, terms and help (hushos.com's by default); app=1 drops the site's links to plans. */
fun privacyUrl(origin: String) = origin.trimEnd('/') + "/privacy?app=1"
fun termsUrl(origin: String) = origin.trimEnd('/') + "/terms?app=1"
fun supportUrl(origin: String) = origin.trimEnd('/') + "/support?app=1"

/*
 * A clip Android keeps out of its copy preview and keyboards' suggestions: a recovery phrase,
 * or a link whose secret opens the file. The flag's constant arrived in API 33; older
 * releases that honour it read the same key.
 */
internal fun sensitiveClip(label: String, text: String): android.content.ClipData =
    android.content.ClipData.newPlainText(label, text).apply {
        description.extras = android.os.PersistableBundle().apply {
            putBoolean(
                if (android.os.Build.VERSION.SDK_INT >= 33) android.content.ClipDescription.EXTRA_IS_SENSITIVE else "android.content.extra.IS_SENSITIVE",
                true,
            )
        }
    }

/*
 * Keeps the window out of screenshots, screen recordings and the recents preview while it shows a secret: a recovery
 * phrase, an authenticator key, backup codes, or a code that passes a second step. The activity's window: a dialog or
 * a sheet is a window of its own and sets its own `securePolicy`.
 */
@Composable
internal fun SecureWindow() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val window = remember(context) {
        generateSequence(context) { (it as? android.content.ContextWrapper)?.baseContext }.filterIsInstance<android.app.Activity>().firstOrNull()?.window
    }
    androidx.compose.runtime.DisposableEffect(window) {
        // Held, not set: a window someone else keeps secure too (the file picker's sign-in, for its whole life) stays that way afterwards.
        val holder = Any()
        window?.let { SecureFlag.hold(it, holder) }
        onDispose { window?.let { SecureFlag.release(it, holder) } }
    }
}

/*
 * Asks the keyboard not to learn from what is typed inside (IME_FLAG_NO_PERSONALIZED_LEARNING): no new words in its
 * dictionary, no suggestions from it later, nothing in its typing history. A keyboard may ignore the flag; the
 * system's and Gboard honour it. Compose has no option for it, so the editor's attributes are amended on the way out.
 */
@OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
@Composable
internal fun NoKeyboardLearning(content: @Composable () -> Unit) {
    androidx.compose.ui.platform.InterceptPlatformTextInput(
        interceptor = { request, next ->
            next.startInputMethod(object : androidx.compose.ui.platform.PlatformTextInputMethodRequest by request {
                override fun createInputConnection(outAttributes: android.view.inputmethod.EditorInfo): android.view.inputmethod.InputConnection {
                    val connection = request.createInputConnection(outAttributes)
                    outAttributes.imeOptions = outAttributes.imeOptions or android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
                    return connection
                }
            })
        },
        content = content,
    )
}
