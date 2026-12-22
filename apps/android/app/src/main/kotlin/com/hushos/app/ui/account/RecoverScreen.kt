package com.hushos.app.ui.account

import androidx.compose.runtime.retain.retain
import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Mail
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.draw.clip
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import com.hushos.app.data.vault.KitScan
import com.hushos.app.data.account.RecoveryKitText
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.AlpineChip
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.SecureWindow
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.tokens.AlpineSpace
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.contextmenu.data.TextContextMenuKeys
import androidx.compose.foundation.text.contextmenu.modifier.filterTextContextMenuComponents
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.PasswordStrength
import com.hushos.app.data.account.SignupRules
import com.hushos.app.data.account.TypedPhrase
import com.hushos.app.ui.NoKeyboardLearning
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.concurrent.Executors

/*
 * Reset your password, in the app: the web's /recover steps and words. The email step,
 * "Check your inbox", the emailed link (which opens the app), then the kit: Scan your kit,
 * Choose the kit file, or Type the 24 words, in that order; then a new password. The new
 * phrase is saved afterwards, signed in, on the recovery phrase page.
 */
@Composable
fun RecoverScreen(model: DriveViewModel, state: DriveState) {
    val flow = model.recovery ?: return
    // Back steps back: out of the scanner or the typed words to the kit choices, from the
    // inbox to the email; only then out of recovery.
    val inner = remember { mutableStateOf<(() -> Unit)?>(null) }
    // With the link used up, leaving is asked about first: there is no way back in without a new one.
    val spent = flow.step == DriveViewModel.RecoveryStep.KIT
    // The reset the question is about: another link's, opened over it or landing late, isn't left by its answer.
    var leaving by retain { mutableStateOf<Auth.RecoveryEnrollment?>(null) }
    val back = {
        val step = inner.value
        when {
            step != null -> step()
            spent -> leaving = flow.enrollment.takeIf { !flow.pending }
            else -> model.recoveryBack()
        }
    }
    BackHandler(onBack = back)
    leaving?.takeIf { spent && it == flow.enrollment }?.let { asked -> AlertDialog(
        onDismissRequest = { leaving = null },
        title = { Text("Leave the reset?") },
        text = { Text("You’ll need a new link.") },
        confirmButton = { TextButton(onClick = { leaving = null; if (model.recovery?.enrollment == asked) model.recoveryBack() }) { Text("Leave") } },
        dismissButton = { TextButton(onClick = { leaving = null }) { Text("Stay") } },
    ) }
    Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
        DestinationBar("", onBack = back)
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S8),
            verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
            when (flow.step) {
                DriveViewModel.RecoveryStep.EMAIL -> EmailStep(model, flow)
                DriveViewModel.RecoveryStep.SENT -> SentStep(model, flow)
                DriveViewModel.RecoveryStep.CHECKING -> {
                    FlowHeading("Checking your link…", null)
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                }
                DriveViewModel.RecoveryStep.LINK_FAILED -> LinkFailed(model, flow)
                DriveViewModel.RecoveryStep.KIT -> KitStep(model, flow, inner)
                DriveViewModel.RecoveryStep.NEW_PHRASE -> {}
            }
        }
    }
}

@Composable
internal fun FlowHeading(title: String, description: String?) {
    Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2), modifier = Modifier.padding(top = AlpineSpace.S4)) {
        Text(title, style = MaterialTheme.typography.headlineMedium)
        description?.let { Text(it, style = MaterialTheme.typography.bodyLarge, color = Alpine.colors.inkMuted) }
    }
}

@Composable
internal fun FlowNote(text: String, danger: Boolean = true) {
    val alpine = Alpine.colors
    Text(text, color = if (danger) alpine.danger else alpine.success, style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.fillMaxWidth().background(if (danger) alpine.dangerSoft else alpine.successSoft, RoundedCornerShape(10.dp)).padding(AlpineSpace.S3))
}

@Composable
private fun EmailStep(model: DriveViewModel, flow: DriveViewModel.RecoveryFlow) {
    var email by rememberSaveable { mutableStateOf(flow.email) }
    var tried by remember { mutableStateOf(false) }
    val invalid = !email.contains("@")
    FlowHeading("Reset your password", "You’ll need your recovery kit or its 24 words.")
    flow.error?.let { FlowNote(it) }
    OutlinedTextField(email, { email = it }, label = { Text("Email") }, singleLine = true, enabled = !flow.pending,
        isError = tried && invalid, supportingText = if (tried && invalid) ({ Text("Enter your email address.") }) else null,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, autoCorrectEnabled = false), modifier = Modifier.fillMaxWidth())
    Button(onClick = { tried = true; if (!invalid) model.sendRecoveryEmail(email) }, enabled = !flow.pending, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
        Text(if (flow.pending) "Sending…" else "Send link")
    }
}

@Composable
private fun SentStep(model: DriveViewModel, flow: DriveViewModel.RecoveryFlow) {
    Icon(Icons.Outlined.Mail, null, tint = Alpine.colors.primary, modifier = Modifier.padding(top = AlpineSpace.S4).size(32.dp))
    FlowHeading("Check your inbox", "We sent a link to ${flow.email}. It works once, for 30 minutes.")
    if (flow.resent) FlowNote("New link sent to ${flow.email}.", danger = false)
    flow.error?.let { FlowNote(it) }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = model::recoveryEmailAgain) { Text("Use another email") }
        TextButton(enabled = !flow.pending, onClick = { model.sendRecoveryEmail(flow.email, again = true) }) { Text(if (flow.pending) "Sending…" else "Send a new link") }
    }
    Text("Not there? Check your spam folder.", style = MaterialTheme.typography.bodySmall, color = Alpine.colors.inkMuted)
}

/* The web's words for a link that can't be used: another flow's, expired or used, or something else. */
@Composable
private fun LinkFailed(model: DriveViewModel, flow: DriveViewModel.RecoveryFlow) {
    val error = flow.error.orEmpty()
    val otherFlow = error.contains("different account flow")
    val expired = Regex("expired|invalid|used|not valid|no longer", RegexOption.IGNORE_CASE).containsMatchIn(error)
    FlowHeading(
        when { otherFlow -> "This link is for something else"; expired -> "This link has expired"; else -> "This link didn’t work" },
        when {
            otherFlow -> "It creates an account. Open the newest email, or send a new one."
            expired -> "Links work once, for 30 minutes."
            else -> error
        },
    )
    Button(onClick = model::recoveryEmailAgain, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Send a new link") }
}

private enum class KitMode { CHOOSE, SCAN, TYPING }

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun KitStep(model: DriveViewModel, flow: DriveViewModel.RecoveryFlow, inner: androidx.compose.runtime.MutableState<(() -> Unit)?>) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    // The words stay in memory, never in saved state: a rotation keeps them, a restart doesn't.
    SecureWindow()
    var mode by retain { mutableStateOf(KitMode.CHOOSE) }
    var kit by retain { mutableStateOf<Pair<String, List<String>>?>(null) }
    var notKit by retain { mutableStateOf(false) }
    var field by retain { mutableStateOf(TextFieldValue("")) }
    val typed = field.text
    var password by retain { mutableStateOf("") }
    // Reset password was pressed: with the words as they are now (typing more clears it), and at all.
    var triedWords by remember { mutableStateOf(false) }
    var tried by remember { mutableStateOf(false) }
    var cameraRefused by remember { mutableStateOf(false) }
    var inWords by remember { mutableStateOf(false) }
    val view = LocalView.current
    val keyboard = LocalSoftwareKeyboardController.current
    val scope = rememberCoroutineScope()
    val atError = remember { BringIntoViewRequester() }
    val atWords = remember { BringIntoViewRequester() }
    val atPassword = remember { BringIntoViewRequester() }
    val wordlist = remember { context.resources.openRawResource(com.hushos.app.R.raw.bip39_english).bufferedReader().readLines().filter { it.isNotBlank() } }
    // Words read from a kit: used as they are when they can be a phrase. A kit changed by hand or damaged opens in the
    // word box instead, where the word that is wrong is named and can be put right.
    val use = { name: String, text: String ->
        notKit = false
        cameraRefused = false
        val read = TypedPhrase(text)
        if (read.valid) { kit = name to read.words.map(String::lowercase); mode = KitMode.CHOOSE }
        else { kit = null; field = TextFieldValue(text, TextRange(text.length)); mode = KitMode.TYPING }
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        // A kit is a few kilobytes; anything much larger isn't one.
        val text = runCatching {
            context.contentResolver.openInputStream(uri)?.use { input -> java.io.ByteArrayOutputStream().also { out -> input.copyTo(BoundedStream(out, 64 * 1024 + 1)) }.toByteArray() }?.takeIf { it.size <= 64 * 1024 }?.decodeToString()
        }.getOrNull()
        val line = text?.let(RecoveryKitText::lineFromKit)
        val name = runCatching {
            context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
        }.getOrNull() ?: "your kit"
        if (line == null) { notKit = true; kit = null } else use(name, line)
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> cameraRefused = !granted; if (granted) mode = KitMode.SCAN }
    SideEffect { inner.value = if (mode != KitMode.CHOOSE || kit != null) ({ mode = KitMode.CHOOSE; kit = null }) else null }
    DisposableEffect(Unit) { onDispose { inner.value = null } }
    // A refusal belongs to the words it was about: another kit or typing clears it.
    LaunchedEffect(mode, kit) { model.clearRecoveryError() }

    val phrase = remember(typed) { TypedPhrase(typed) }
    // Where a word is being typed: a selection is not one, and nothing is once Reset password was pressed.
    val cursor = field.selection.end.takeIf { inWords && !triedWords && field.selection.collapsed }
    val words = if (mode == KitMode.TYPING) phrase.words else kit?.second
    val choosing = mode != KitMode.TYPING && kit == null
    val typedError = if (mode == KitMode.TYPING) phrase.problem(cursor) ?: (if (triedWords) phrase.refusal() else null) else null
    val passwordError = if (password.isEmpty()) "Type a new password. At least ${SignupRules.PASSWORD_MIN} characters." else SignupRules.password(password)

    // Always answers: the reset, or what is missing, beside its box, brought into view and said aloud.
    fun submit() {
        if (flow.pending || words == null) return
        tried = true
        triedWords = true
        // Only the keyboard goes: with the focus gone too, Enter on a real keyboard would press the back arrow next.
        keyboard?.hide()
        val refusal = if (mode == KitMode.TYPING) phrase.refusal() else null
        val (said, at) = when {
            refusal != null -> refusal to atWords
            passwordError != null -> passwordError to atPassword
            else -> return model.recover(words, password)
        }
        @Suppress("DEPRECATION") view.announceForAccessibility(said)
        // Once the keyboard is on its way down, or there is no room to bring it into.
        scope.launch { delay(KEYBOARD_LEAVES_MS); at.bringIntoView() }
    }
    LaunchedEffect(flow.error) { if (flow.error != null) atError.bringIntoView() }

    FlowHeading(
        if (choosing) "Use your recovery kit" else "Choose a new password",
        if (choosing) "Your recovery kit first, then a new password."
        else null,
    )
    flow.error?.let { Box(Modifier.bringIntoViewRequester(atError).semantics { liveRegion = LiveRegionMode.Polite }) { FlowNote(it) } }
    when {
        mode == KitMode.SCAN -> {
            Text("Hold your kit’s code inside the frame.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            KitScanner { found -> use("your kit’s code", found.joinToString(" ")) }
            TextButton(onClick = { mode = KitMode.CHOOSE }) { Text("Cancel") }
        }
        choosing -> {
            if (notKit) FlowNote("That isn’t a HushOS recovery kit. Choose hushos-recovery-kit.txt, or type the words.")
            if (cameraRefused) FlowNote("Allow HushOS to use the camera to scan your kit.")
            KitChoice(Icons.Outlined.QrCodeScanner, "Scan your kit") {
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) mode = KitMode.SCAN
                else permission.launch(Manifest.permission.CAMERA)
            }
            KitChoice(Icons.Outlined.Description, "Choose the kit file", "hushos-recovery-kit.txt") {
                pick.launch(arrayOf("text/plain", "*/*"))
            }
            KitChoice(Icons.Outlined.Edit, "Type the 24 words") { cameraRefused = false; mode = KitMode.TYPING }
            Text("It’s read on this phone and never uploaded.", style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
        }
        mode == KitMode.TYPING -> {
            Column(Modifier.bringIntoViewRequester(atWords)) {
                Row(Modifier.fillMaxWidth().padding(bottom = AlpineSpace.S2), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                    Text("Recovery phrase", style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f))
                    Text("${phrase.known} of ${RecoveryKitText.WORDS} words", style = MaterialTheme.typography.labelLarge,
                        color = if (phrase.valid) alpine.success else alpine.inkMuted)
                }
                // The keyboard is asked not to learn the words, and nothing copies them out of the box: paste and select stay.
                NoKeyboardLearning {
                    OutlinedTextField(field, { if (it.text != typed) { model.clearRecoveryError(); triedWords = false }; field = it }, enabled = !flow.pending, minLines = 3, isError = typedError != null,
                        textStyle = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace),
                        visualTransformation = WrongWords(phrase.wrong(cursor), alpine.danger),
                        supportingText = typedError?.let { { Text(it, Modifier.semantics { if (!triedWords) liveRegion = LiveRegionMode.Polite }) } },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                        modifier = Modifier.fillMaxWidth().onFocusChanged { inWords = it.isFocused }.leavesOnTab().staysHere())
                }
            }
            // The word at the cursor, completed from the BIP-39 list; the cursor lands after it.
            val at = field.selection.end.takeIf { field.selection.collapsed }
            val suggestions = phrase.completions(at, wordlist)
            if (suggestions.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                for (word in suggestions) AlpineChip(word, selected = false, onClick = {
                    val (text, place) = phrase.completed(word, at)
                    field = TextFieldValue(text, TextRange(place))
                })
            }
            TextButton(onClick = { mode = KitMode.CHOOSE }) { Text("Use your recovery kit instead") }
        }
        else -> kit?.let { (file, found) ->
            Row(Modifier.fillMaxWidth().background(alpine.successSoft, RoundedCornerShape(10.dp)).padding(AlpineSpace.S3), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Outlined.CheckCircle, null, tint = alpine.success, modifier = Modifier.size(18.dp))
                Text("24 of 24 words read from $file", color = alpine.success, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f).padding(start = AlpineSpace.S2))
                TextButton(onClick = { kit = null }) { Text("Use a different kit") }
            }
            PhraseWords(found.joinToString(" "))
        }
    }
    if (!choosing && mode != KitMode.SCAN) {
        Column(Modifier.bringIntoViewRequester(atPassword)) {
            PasswordField(password, { password = it }, "New password", enabled = !flow.pending, says = true,
                error = if (tried) passwordError else null, onGo = ::submit, note = { StrengthNote(password) })
        }
        Button(enabled = !flow.pending, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), onClick = ::submit) { Text(if (flow.pending) "Resetting…" else "Reset password") }
    }
}

/* How hard the password would be to guess, as it is typed; before it, what it needs. */
@Composable
internal fun StrengthNote(password: String) {
    val alpine = Alpine.colors
    val strength = PasswordStrength.of(password)
    Text(buildAnnotatedString {
        if (strength.label.isNotEmpty()) {
            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = when (strength.score) { 0 -> alpine.danger; 1 -> alpine.warning; else -> alpine.success })) { append(strength.label) }
            append(" · ")
        }
        append(strength.hint)
    })
}

/* The keyboard's way down, before what it covered can be shown. */
private const val KEYBOARD_LEAVES_MS = 250L

/* The words that aren't recovery words, underlined in the box. */
private class WrongWords(private val wrong: List<IntRange>, private val colour: Color) : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText {
        val style = SpanStyle(color = colour, textDecoration = TextDecoration.Underline)
        val spans = wrong.filter { it.last < text.length }.map { AnnotatedString.Range(style, it.first, it.last + 1) }
        return TransformedText(AnnotatedString(text.text, spans), OffsetMapping.Identity)
    }
    override fun equals(other: Any?) = other is WrongWords && other.wrong == wrong && other.colour == colour
    override fun hashCode() = 31 * wrong.hashCode() + colour.hashCode()
}

/* No phrase has a tab in it, and a real keyboard has no other way out of a box with many lines. */
@Composable
private fun Modifier.leavesOnTab(): Modifier {
    val focus = LocalFocusManager.current
    return onPreviewKeyEvent {
        if (it.key != Key.Tab) return@onPreviewKeyEvent false
        if (it.type == KeyEventType.KeyDown) focus.moveFocus(if (it.isShiftPressed) FocusDirection.Previous else FocusDirection.Next)
        true
    }
}

/* What is typed here can't be copied, cut, translated or searched for: the clipboard and the apps behind those are not this phone's alone. */
private fun Modifier.staysHere(): Modifier = this
    .filterTextContextMenuComponents { it.key == TextContextMenuKeys.PasteKey || it.key == TextContextMenuKeys.SelectAllKey }
    .onPreviewKeyEvent {
        (it.isCtrlPressed && (it.key == Key.C || it.key == Key.X || it.key == Key.Insert)) || (it.isShiftPressed && it.key == Key.Delete) || it.key == Key.Copy || it.key == Key.Cut
    }

@Composable
private fun KitChoice(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, detail: String? = null, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).background(alpine.surface, RoundedCornerShape(16.dp)).clickable(onClick = onClick).padding(AlpineSpace.S4),
        verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = alpine.primary)
        Column(Modifier.padding(start = AlpineSpace.S4)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            detail?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
        }
    }
}

/* The camera, reading frames for a kit's QR code on the phone; the first code that holds a phrase ends it. */
@Composable
private fun KitScanner(onPhrase: (List<String>) -> Unit) = QrCamera(KitScan::phrase, onPhrase)

/*
 * The camera, reading frames on the phone for a QR code `read` makes something of (a frame's brightness plane, its
 * width, height and row stride); the first one that does ends it. Nothing about a frame leaves the device. Also the
 * camera an approval's code is scanned with (DeviceApprovalUi.kt).
 */
@Composable
internal fun <T : Any> QrCamera(read: (ByteArray, Int, Int, Int) -> T?, onFound: (T) -> Unit) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current
    val executor = remember { Executors.newSingleThreadExecutor() }
    var done by remember { mutableStateOf(false) }
    DisposableEffect(Unit) { onDispose { executor.shutdown() } }
    AndroidView(
        factory = { ctx ->
            // Drawn as an ordinary view: a surface of its own runs over the words above and below its frame.
            val view = PreviewView(ctx).apply { implementationMode = PreviewView.ImplementationMode.COMPATIBLE }
            val future = ProcessCameraProvider.getInstance(ctx)
            future.addListener({
                val provider = future.get()
                val preview = Preview.Builder().build().also { it.surfaceProvider = view.surfaceProvider }
                val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
                analysis.setAnalyzer(executor) { image ->
                    image.use {
                        if (done) return@use
                        val plane = it.planes[0]
                        val buffer = plane.buffer
                        val bytes = ByteArray(buffer.remaining()).also(buffer::get)
                        read(bytes, it.width, it.height, plane.rowStride)?.let { found ->
                            done = true
                            ContextCompat.getMainExecutor(context).execute { provider.unbindAll(); onFound(found) }
                        }
                    }
                }
                runCatching {
                    provider.unbindAll()
                    provider.bindToLifecycle(lifecycle, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
                }.recoverCatching {
                    provider.bindToLifecycle(lifecycle, CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis)
                }
            }, ContextCompat.getMainExecutor(ctx))
            view
        },
        modifier = Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(16.dp)).background(Alpine.colors.ink),
    )
}

/* Takes up to `limit` bytes and quietly drops the rest, so an oversized file is read only that far. */
private class BoundedStream(private val out: java.io.OutputStream, private val limit: Int) : java.io.OutputStream() {
    private var written = 0
    override fun write(b: Int) { if (written < limit) { out.write(b); written++ } else throw java.io.IOException("Too large") }
    override fun write(b: ByteArray, off: Int, len: Int) {
        val room = limit - written
        if (room <= 0) throw java.io.IOException("Too large")
        val n = minOf(room, len)
        out.write(b, off, n)
        written += n
        if (n < len) throw java.io.IOException("Too large")
    }
}
