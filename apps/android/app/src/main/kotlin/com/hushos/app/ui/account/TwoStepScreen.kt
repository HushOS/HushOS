package com.hushos.app.ui.account

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Block
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Pin
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.retain.RetainedEffect
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewModelScope
import com.hushos.app.data.account.AppSetup
import com.hushos.app.data.account.ApprovedRequest
import com.hushos.app.data.account.AskPhase
import com.hushos.app.data.account.KeyName
import com.hushos.app.data.account.KeySetup
import com.hushos.app.data.account.KeySheet
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.account.SecurityEvent
import com.hushos.app.data.account.SignInStep
import com.hushos.app.data.account.StepAnswer
import com.hushos.app.data.account.StepDraft
import com.hushos.app.data.account.StepNote
import com.hushos.app.data.account.StepPurpose
import com.hushos.app.data.account.StepUp
import com.hushos.app.data.account.StepWords
import com.hushos.app.data.account.TotpEnrolment
import com.hushos.app.data.account.TwoStep
import com.hushos.app.data.account.TwoStepStatus
import com.hushos.app.data.account.TypedPhrase
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.FieldLabel
import com.hushos.app.ui.NoKeyboardLearning
import com.hushos.app.ui.SecureWindow
import com.hushos.app.ui.SensitiveClipboard
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.sensitiveClip
import com.hushos.app.ui.shareChooser
import com.hushos.core.StepMethod
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/*
 * Two-step sign-in (docs/two-step-design.md 4 to 7), as the web has it: the step a sign-in stops at,
 * the step a security change asks for, and Settings › Two-step sign-in, where it is turned on with a
 * passkey or security key or an authenticator app, its backup codes are shown once, methods are
 * added, named, replaced and removed, one kind is made the default, new codes are made, and the
 * account's recent security activity is listed. Codes are checked on the server; the recovery phrase
 * is signed on this phone and never leaves it; a passkey or security key answers through the
 * system's own sheet (`PasskeySheet`): at a sign-in whose usual way it is, as the step opens, and
 * otherwise on a press. The words are the web's and the server's own.
 */

private val StepMethod.label: String get() = when (this) {
    StepMethod.WEBAUTHN -> "Passkey or security key"
    StepMethod.TOTP -> "Code from your authenticator app"
    StepMethod.BACKUP -> "Backup code"
    StepMethod.PHRASE -> "Recovery phrase"
    StepMethod.DEVICE -> "Another device"
}

private val StepMethod.other: String get() = when (this) {
    StepMethod.WEBAUTHN -> "Use your passkey or security key"
    StepMethod.TOTP -> "Use your authenticator app"
    StepMethod.BACKUP -> "Use a backup code"
    StepMethod.PHRASE -> "Use your recovery phrase"
    StepMethod.DEVICE -> "Use another device"
}

/*
 * The ways whose own part of the screen is a secret: the recovery phrase as it is typed, and the QR code and the code
 * another device is shown, which pass the step for whoever reads them. Their window stays out of screenshots, screen
 * recordings and the recents preview.
 */
internal val StepMethod.secret: Boolean get() = this == StepMethod.PHRASE || this == StepMethod.DEVICE

private val mono @Composable get() = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace)

/*
 * What a step is answered with, one way at a time: the account's usual way first (the server's
 * order), the field its answer is typed in (a code, filled from a password manager or a message; a
 * backup code; or the phrase) with what is wrong with it or what to type beneath, and the other ways
 * behind one control. A passkey or security key has no field: the form's own button asks for it.
 * Another device has none either: its panel (`ask`: where the request to it stands) shows the QR code,
 * then the code to type there. `onAsk` makes the request, and is only ever called from a press;
 * `inlineAsk` puts that press in the panel, for a form whose own button sends the change.
 * `note`: the one line above the fields when the server left something out (StepNote). `bare`: the sign-in
 * screen, whose button says Use your passkey and whose request panel says what to do: neither has a label there.
 */
@Composable
internal fun StepFields(
    methods: List<StepMethod>, draft: StepDraft, onDraft: (StepDraft) -> Unit, problem: String, enabled: Boolean,
    focus: Boolean = false, offered: Boolean = true, onGo: (() -> Unit)? = null, note: String = "",
    ask: AskPhase = AskPhase.Idle, onAsk: () -> Unit = {}, inlineAsk: Boolean = false, bare: Boolean = false,
) {
    val alpine = Alpine.colors
    val method = draft.shown(methods)
    // Nothing this build knows was offered: update. The ways ran out after refusals: updating would not help.
    if (method == null) { Text(if (offered) StepWords.NO_WAY_LEFT else StepWords.CANNOT_ANSWER, color = alpine.danger, style = MaterialTheme.typography.bodyMedium); return }
    // The phrase on screen opens the account, and the code for another device passes this step: out of screenshots,
    // recordings and the recents preview, as the phrase is everywhere else it is typed or shown.
    if (method.secret) SecureWindow()
    val focusRequester = remember { FocusRequester() }
    if (focus && method != StepMethod.WEBAUTHN && method != StepMethod.DEVICE) LaunchedEffect(method) { runCatching { focusRequester.requestFocus() } }
    val go = KeyboardActions(onGo = { onGo?.invoke() })
    val phrase = remember(method, draft.phrase) { if (method == StepMethod.PHRASE) TypedPhrase(draft.phrase) else null }
    // The box's own cursor, in memory only as the draft is. Another text than it reported (another step's) starts at its end.
    var words by remember { mutableStateOf(TextFieldValue(draft.phrase, TextRange(draft.phrase.length))) }
    var inWords by remember { mutableStateOf(false) }
    val shownWords = if (words.text == draft.phrase) words else TextFieldValue(draft.phrase, TextRange(draft.phrase.length))
    // Where a word is being typed: a selection is not one.
    val cursor = shownWords.selection.end.takeIf { inWords && shownWords.selection.collapsed }
    // What the last press came to stands until something is typed; before one, a word that isn't a recovery word is named already.
    val wrong = problem.ifEmpty { phrase?.problem(cursor).orEmpty() }
    val fieldNote: @Composable () -> Unit = {
        Column {
            phrase?.let { Text("${it.known} of 24 words", color = if (it.valid) alpine.success else alpine.inkMuted) }
            // The label and the field say what to type: nothing beneath but what was wrong with it.
            if (wrong.isNotEmpty()) Text(wrong)
        }
    }
    if (note.isNotEmpty()) Text(note, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
    // What is typed here opens an account: the keyboard is asked not to learn it.
    NoKeyboardLearning {
        when (method) {
            // No field, and nothing asked yet: the phone's sheet opens when the form's button is pressed.
            StepMethod.WEBAUTHN -> if (!bare || problem.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S1)) {
                if (!bare) FieldLabel(method.label)
                // A key that wasn't used is said aloud: nothing else on the screen changed.
                if (problem.isNotEmpty()) Text(
                    problem, style = MaterialTheme.typography.bodyMedium, color = alpine.danger, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            StepMethod.TOTP -> OutlinedTextField(
                value = draft.totp, onValueChange = { typed -> onDraft(draft.copy(method = method, totp = typed.filter { it in '0'..'9' || it == ' ' }.take(7))) },
                label = { Text(method.label) }, placeholder = { Text("000000") }, singleLine = true, enabled = enabled, isError = problem.isNotEmpty(), supportingText = if (problem.isNotEmpty() || method == StepMethod.PHRASE) fieldNote else null,
                textStyle = mono.copy(letterSpacing = 3.sp),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Go, autoCorrectEnabled = false), keyboardActions = go,
                modifier = Modifier.fillMaxWidth().focusRequester(focusRequester).semantics { contentType = ContentType.SmsOtpCode },
            )
            StepMethod.BACKUP -> OutlinedTextField(
                value = draft.backup, onValueChange = { typed -> onDraft(draft.copy(method = method, backup = typed.take(16))) },
                label = { Text(method.label) }, placeholder = { Text("XXXXX-XXXXX") }, singleLine = true, enabled = enabled, isError = problem.isNotEmpty(), supportingText = if (problem.isNotEmpty() || method == StepMethod.PHRASE) fieldNote else null,
                textStyle = mono.copy(letterSpacing = 1.sp),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, capitalization = KeyboardCapitalization.Characters, imeAction = ImeAction.Go, autoCorrectEnabled = false),
                keyboardActions = go, modifier = Modifier.fillMaxWidth().focusRequester(focusRequester),
            )
            StepMethod.PHRASE -> OutlinedTextField(
                value = shownWords, onValueChange = { typed -> words = typed; if (typed.text != draft.phrase) onDraft(draft.copy(method = method, phrase = typed.text)) },
                label = { Text(method.label) }, minLines = 4, enabled = enabled, isError = wrong.isNotEmpty(), supportingText = fieldNote, textStyle = mono,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                modifier = Modifier.fillMaxWidth().focusRequester(focusRequester).onFocusChanged { inWords = it.isFocused },
            )
            // No field either: the other device's QR code, then the code to type there, and only what the server said beneath.
            StepMethod.DEVICE -> Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                if (!bare) FieldLabel(method.label)
                // In a form the other device is asked from here, on this press; the form's own button sends the change once it approved.
                if (inlineAsk && ask is AskPhase.Idle) TextButton(onClick = onAsk, enabled = enabled) { Text(method.other) }
                else DeviceAskPanel(ask, inlineAgain = inlineAsk, enabled = enabled, again = onAsk)
                if (problem.isNotEmpty()) Text(problem, style = MaterialTheme.typography.bodyMedium, color = alpine.danger, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
        }
    }
    // The sign-in screen puts the other ways in its own row, beside Start again.
    if (!bare) OtherWays(methods, draft, onDraft, enabled)
}

/* The other ways, in the server's order, behind one control: a menu, as the platform offers a choice. Flush with the field's edge. */
@Composable
internal fun OtherWays(methods: List<StepMethod>, draft: StepDraft, onDraft: (StepDraft) -> Unit, enabled: Boolean) {
    val method = draft.shown(methods) ?: return
    val others = methods.filter { it != method }
    if (others.isEmpty()) return
    Box {
        var choosing by remember { mutableStateOf(false) }
        TextButton(enabled = enabled, onClick = { choosing = true }, contentPadding = PaddingValues(0.dp)) {
            Text("Use another way", color = Alpine.colors.ink, fontWeight = FontWeight.SemiBold)
        }
        DropdownMenu(expanded = choosing, onDismissRequest = { choosing = false }) {
            for (other in others) DropdownMenuItem(text = { Text(other.other) }, onClick = { choosing = false; onDraft(draft.copy(method = other)) })
        }
    }
}

/*
 * A change's step, for the forms: asked for when the form opens if the account has one, proved with
 * the change, and after a refusal either explained beside its field or asked for afresh. In memory
 * only: what is typed for a step never reaches saved state.
 */
internal class StepUpHolder(private val model: DriveViewModel, purpose: StepPurpose) {
    var step by mutableStateOf(StepUp(purpose))

    /* The phone's sheet is up for this step's key: the form waits for it, and sends nothing meanwhile. */
    var asking by mutableStateOf(false)
        private set

    /* The request to another device, when that is how this step is answered (DeviceApprovalUi.kt). Let go when the form goes (StepUpFields). */
    val ask = model.deviceAsk()

    /* A step to answer: a request made for the one before it is let go. */
    private fun take(challenge: com.hushos.core.StepChallenge?, keep: Boolean = false) {
        ask.stop()
        step = step.take(challenge, keep)
    }

    /* What was typed, or a way chosen under Use another way. Choosing another device is the press that asks it; choosing anything else lets a request go. */
    fun typed(next: StepDraft) {
        val chose = next.method != step.shown
        if (!chose) { step = step.typed(next); return }
        // Another way was chosen: the request to the other device, and what it approved, are let go with it.
        ask.stop()
        step = step.typed(next.copy(approved = null))
        if (next.method == StepMethod.DEVICE) askDevice()
    }

    /*
     * Asks another device to approve this step, with this phone's own device key. Only from a press:
     * opening a form never sends a prompt. One request at a time: asked when nothing is out, or again
     * once the last one ended. Once it approved, the form's own button sends the change with that request.
     */
    fun askDevice() {
        val challenge = step.challenge ?: return
        if (step.shown != StepMethod.DEVICE || asking || step.deviceApproved || !(ask.phase is AskPhase.Idle || ask.phase is AskPhase.Ended)) return
        val token = challenge.token
        step = step.typed(step.draft)
        val request = model.changeAsk(token, step.purpose.wire) ?: run { step = step.say(Problems.SERVER); return }
        ask.begin(
            request,
            approved = { answer -> (answer.proof as? com.hushos.core.StepProof.Device)?.let { step = step.approved(ApprovedRequest(token, it.requestId)) } },
            failed = { failure ->
                if (failure is com.hushos.app.data.drive.NotAuthenticated) model.sessionEnded(request.wire.session)
                // Could not be asked: the server's words beside the step, with the other ways still there.
                else model.viewModelScope.launch { failed(failure)?.let { step = step.say(it) } }
            },
        )
    }

    /* The one line above the step's fields, when the server left something out. */
    val note: String get() = step.challenge?.let { StepNote.of(it, model.passkeys, change = true) }.orEmpty()

    /* The form opened: an account with the step sees its fields from the start. Quiet when that can't be told; the change's own refusal asks then. */
    suspend fun prepare() {
        if (step.asked) return
        val status = model.twoStep { TwoStep.status(it) }.getOrNull() ?: return
        if (!status.on) return
        model.stepChallenge(step.purpose).getOrNull()?.let { take(it) }
    }

    /*
     * What the change carries (null when no step is asked). `ready` is false when it cannot be sent yet: what was typed
     * is not ready, or the key did not answer, and the field says why. A passkey or security key is asked here, by the
     * press that makes the change, through `sheet`.
     */
    suspend fun prove(sheet: KeySheet): Pair<Boolean, StepAnswer?> {
        if (asking) return false to null
        // With another device as the way there is nothing to carry until it approved: the press asks it, if nothing has yet, and the change waits.
        if (step.asked && step.shown == StepMethod.DEVICE && !step.deviceApproved) {
            if (ask.idle) askDevice()
            return false to null
        }
        asking = true
        try {
            return when (val proof = step.prove(sheet)) {
                StepUp.Proof.None -> true to null
                is StepUp.Proof.Ready -> true to proof.answer
                is StepUp.Proof.Unready -> { step = proof.step; false to null }
            }
        } finally {
            asking = false
        }
    }

    /* After a failed change: null when the step's own fields say what happened, else the words for the form. */
    suspend fun failed(error: Throwable): String? {
        val (next, updated) = step.failed(error)
        step = updated
        return when (next) {
            StepUp.Next.NOT_STEP -> Problems.say(error, Problems.SERVER)
            StepUp.Next.AGAIN -> {
                // The request the change carried is no longer its answer. `step-pending`: the approval had not landed, and
                // the wait goes on. Anything else ended the request: it can be asked again.
                if (ask.phase is AskPhase.Approved && !step.deviceApproved) {
                    if ((error as? com.hushos.app.data.account.StepRefused)?.refusal == com.hushos.core.StepRefusal.PENDING) ask.resume() else ask.stop()
                }
                null
            }
            StepUp.Next.RENEW -> model.stepChallenge(step.purpose).fold(
                { fresh -> take(fresh, keep = true); null },
                { Problems.say(it, Problems.SERVER) },
            )
        }
    }
}

/* The step's fields inside a form that changes the account: under the form's own fields, answered with the same press. */
@Composable
internal fun StepUpFields(holder: StepUpHolder, enabled: Boolean) {
    // The form went for good (not a rotation or a fold): nothing goes on asking another device behind it.
    RetainedEffect(holder) { onRetire { holder.ask.stop() } }
    val step = holder.step
    if (!step.asked) return
    Text("This needs your second step too.", style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted)
    StepFields(
        step.methods, step.draft, holder::typed, step.problem, enabled && !holder.asking, offered = step.challenge?.methods?.isNotEmpty() == true, note = holder.note,
        ask = holder.ask.phase, onAsk = holder::askDevice, inlineAsk = true,
    )
}

/*
 * A form's press that may carry the step: started at once (a second press finds the first under way), and suspended
 * only while the phone's sheet is up for a key. `send` runs with the step's answer once there is one to send.
 */
internal fun kotlinx.coroutines.CoroutineScope.withStep(holder: StepUpHolder, sheet: KeySheet, send: (StepAnswer?) -> Unit) {
    launch(start = CoroutineStart.UNDISPATCHED) {
        val (ready, twoStep) = holder.prove(sheet)
        if (ready) send(twoStep)
    }
}

/* MARK: Signing in */

/*
 * The second step of a sign-in: the password was right, and the account asks for its passkey or
 * security key, a code, a backup code or the recovery phrase before anything is handed over. It opens
 * on the account's usual way, with the rest behind Use another way. A wrong answer stays here; a step
 * that is over goes back to the password with why (DriveViewModel.answerStep); a reply that never
 * arrived offers the same answer again. Nothing leaves the person on a screen that can no longer be
 * answered. What the screen holds and does with a press is `SignInStep`, tested away from it.
 */
@Composable
fun SignInStepScreen(model: DriveViewModel, challenge: com.hushos.core.StepChallenge) {
    val alpine = Alpine.colors
    // In memory only, and new for each step: saved state is written to disk when the process is put away. Retained:
    // the answer's callback writes to it, and may come back to a rebuilt screen.
    var step by retain(challenge.token) { mutableStateOf(SignInStep(challenge)) }
    // Held by the view model, with the request: a screen rebuilt while the answer is out still shows it, and sends no second one.
    val busy = model.stepBusy
    // The system's sheet for a key. Having it asks nothing: the step opening on a key, or the press below, does.
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    /* The phone's sheet is up. This screen's own: one rebuilt meanwhile has left the sheet, and nothing was sent. */
    var asking by remember(challenge.token) { mutableStateOf(false) }
    val method = step.shown
    // The request to another device, while that is the way on screen: the view model's, as the answer is.
    val ask = model.stepAsk.phase

    /*
     * Asks another device, with the key this sign-in holds for it: as the step opens on it, or from a press. Once approved the view model
     * answers the step with the request and the app is signed in; a request that ended stays here with Ask again.
     */
    fun askDevice() {
        if (busy || asking || step.shown != StepMethod.DEVICE) return
        step = step.asking()
        // Could not be asked (the server's words, and the other ways), or the answer's reply was lost (the same one goes again).
        model.askStepDevice(step.methods) { outcome, answer -> step = step.after(outcome, answer) }
    }

    /* What was typed, or a way chosen under Use another way. Choosing another device is the press that asks it; choosing anything else lets a request go. */
    fun typed(next: StepDraft) {
        val chose = next.method != step.shown
        step = step.typed(next)
        if (!chose) return
        if (next.method == StepMethod.DEVICE) askDevice() else model.stepAsk.stop()
    }

    /* `quiet`: the sheet the step opened by itself. Closed, it says nothing: the button asks again. */
    fun submit(quiet: Boolean = false) {
        if (busy || asking || method == null) return
        // Another device is asked, or asked again, from here; a lost reply to its answer goes the usual road below.
        if (method == StepMethod.DEVICE && step.lost == null) { if (step.pressable(busy, ask)) askDevice(); return }
        asking = true
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                when (val pressed = step.pressed(sheet)) {
                    is SignInStep.Pressed.Stay -> if (!quiet) step = pressed.step
                    is SignInStep.Pressed.Send -> {
                        step = pressed.step
                        model.answerStep(pressed.answer, pressed.step.methods) { outcome -> step = step.after(outcome, pressed.answer) }
                    }
                }
            } finally {
                asking = false
            }
        }
    }

    // The usual way starts by itself, once for each step: the key's sheet, or the request to another device.
    var started by retain(challenge.token) { mutableStateOf(false) }
    LaunchedEffect(challenge.token) {
        if (started) return@LaunchedEffect
        started = true
        when (step.shown) {
            StepMethod.WEBAUTHN -> submit(quiet = true)
            StepMethod.DEVICE -> askDevice()
            else -> {}
        }
    }

    BackHandler(enabled = !busy) { model.cancelStep() }
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(AlpineSpace.S6),
        verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3),
    ) {
        Text("One more step", style = MaterialTheme.typography.headlineLarge)
        Spacer(Modifier.height(AlpineSpace.S2))
        if (step.notice.isNotEmpty()) Text(
            step.notice, color = alpine.warning, style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.fillMaxWidth().background(alpine.warningSoft, RoundedCornerShape(16.dp)).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S3),
        )
        StepFields(
            step.methods, step.draft, ::typed, step.fieldError, enabled = !busy && !asking, focus = true, offered = challenge.methods.isNotEmpty(), onGo = ::submit,
            note = StepNote.of(challenge, model.passkeys, change = false), ask = ask, onAsk = ::askDevice, bare = true,
        )
        // Another device has no button while it is asked: its approval signs in. Ask again, or a lost reply's Try again, has one.
        if (method != null && (method != StepMethod.DEVICE || step.pressable(busy, ask))) Button(onClick = ::submit, enabled = !asking && step.pressable(busy, ask), modifier = Modifier.fillMaxWidth().padding(top = AlpineSpace.S2).height(48.dp)) {
            Text(step.button(busy, ask))
        }
        // One row under the button, flush with its edges: the other ways at the start, Start again at the end.
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            OtherWays(step.methods, step.draft, ::typed, enabled = !busy && !asking)
            Spacer(Modifier.weight(1f))
            TextButton(onClick = { model.cancelStep() }, enabled = !busy, contentPadding = PaddingValues(0.dp)) { Text("Start again", color = alpine.inkMuted) }
        }
    }
}

/* MARK: Settings › Two-step sign-in */

private enum class TwoStepPage { MAIN, ON, REPLACE, ADD_APP, KEY, DEVICE, REMOVE, CODES }

/* "13 Nov", and the minute as the emails carry it: "13 Nov, 14:08". */
private fun day(iso: String?): String? = iso?.let {
    runCatching {
        DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(java.util.Locale.UK, "dMMM"), java.util.Locale.UK)
            .format(Instant.parse(it).atZone(ZoneId.systemDefault()))
    }.getOrNull()
}

private fun minute(context: android.content.Context, iso: String?): String? = iso?.let {
    runCatching {
        val at = Instant.parse(it).atZone(ZoneId.systemDefault())
        val clock = if (android.text.format.DateFormat.is24HourFormat(context)) "HH:mm" else "h:mm a"
        "${day(iso)}, ${DateTimeFormatter.ofPattern(clock).format(at)}"
    }.getOrNull()
}

/* The kind asked for first, in a word on a quiet fill beside its heading. */
@Composable
private fun DefaultBadge() {
    val alpine = Alpine.colors
    Text("Default", style = MaterialTheme.typography.labelSmall, color = alpine.ink, maxLines = 1,
        modifier = Modifier.padding(end = AlpineSpace.S3).background(alpine.fill, RoundedCornerShape(4.dp)).padding(horizontal = 6.dp, vertical = 1.dp))
}

/* A label and what it is now, on one row: the label at the start, the value at the end. */
@Composable
private fun SettingValue(label: String, value: String) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.weight(1f))
        Text(value, style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
    }
}

/* A line of the settings: what is so, said plainly under its heading. */
@Composable
private fun SettingLine(text: String, danger: Boolean = false, strong: Boolean = false, warning: Boolean = false) {
    val alpine = Alpine.colors
    Text(text, style = MaterialTheme.typography.bodyLarge, fontWeight = if (strong || warning) FontWeight.SemiBold else null,
        color = if (danger) alpine.danger else if (warning) alpine.warning else if (strong) alpine.ink else alpine.inkMuted,
        modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2))
}

/* One key: its name, where it lives and when it was added and last used, and its two actions, as a device's row has them. */
@Composable
private fun KeyRow(method: TwoStepStatus.Method, removeWords: String, onRename: () -> Unit, onRemove: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = AlpineSpace.S4, end = AlpineSpace.S2, top = AlpineSpace.S2, bottom = AlpineSpace.S2),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(method.shownName, style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
            val detail = method.detail(::day)
            if (detail.isNotEmpty()) Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
        TextButton(onClick = onRename) { Text("Rename") }
        TextButton(onClick = onRemove) { Text(removeWords, color = alpine.danger) }
    }
}

@Composable
fun TwoStepScreen(model: DriveViewModel, state: DriveState, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    var page by rememberSaveable { mutableStateOf(TwoStepPage.MAIN) }
    var status by remember { mutableStateOf<TwoStepStatus?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var events by remember { mutableStateOf<List<SecurityEvent>>(emptyList()) }
    var allEvents by rememberSaveable { mutableStateOf(false) }
    var attempt by remember { mutableStateOf(0) }
    /*
     * The method a removal page was opened for, and whether it was the account's only one (then it is Turn off).
     * Retained, as the page's password is: a rotation or a fold keeps the page; a process put away does not.
     */
    var removing by retain { mutableStateOf<Pair<TwoStepStatus.Method, Boolean>?>(null) }
    /* Whether the key being added is the account's first method: it turns the step on. Decided when its page opens. */
    var keyFirst by rememberSaveable { mutableStateOf(false) }
    /* The same for Approve on another device. */
    var deviceFirst by rememberSaveable { mutableStateOf(false) }
    /* Whether this phone holds the account's device key: it asks another device with it. Read with the settings. */
    var ownKey by remember { mutableStateOf(false) }
    var renaming by retain { mutableStateOf<TwoStepStatus.Method?>(null) }
    /* Changing which kind is asked first: under way, and what the server said if it refused. */
    var moving by remember { mutableStateOf(false) }
    var moveProblem by remember { mutableStateOf<String?>(null) }
    val email = state.user?.email.orEmpty()
    // Whether this phone can use a passkey or security key for this server: only then is there an Add.
    val passkeys = model.passkeys

    val flow = model.twoStepFlow
    // Read again after every change, and whenever a reply was lost: nothing else says what the account now is.
    LaunchedEffect(attempt, flow.reread) {
        model.twoStep { TwoStep.status(it) }.fold(
            { next ->
                ownKey = model.ownsDeviceKey()
                status = next; problem = null; loaded = true
                // The log is beside the settings, never instead of them: a failure there leaves it out.
                if (next != null) model.twoStep { TwoStep.securityEvents(it) }.getOrNull()?.let { events = it }
            },
            { failure -> if (failure !is com.hushos.app.data.drive.NotAuthenticated) problem = Problems.say(failure, "Two-step sign-in couldn’t be loaded.") },
        )
    }
    fun open(next: TwoStepPage) { model.twoStepReset(); moveProblem = null; page = next }
    fun leave() { model.twoStepReset(); page = TwoStepPage.MAIN; removing = null; attempt++ }
    fun finish(said: String) { if (said.isNotEmpty()) model.notify(said); leave() }
    // A change that has nothing more to show (the app replaced, a method added or removed) closes its page and says so.
    LaunchedEffect(flow.finished) { flow.finished?.let(::finish) }
    // A removal page with nothing left to remove. Its reply was lost and the settings, read again, say the step is off
    // or the method is gone; or the page came back from saved state without the method it was opened for.
    LaunchedEffect(page, status, flow.pending, removing) {
        if (page != TwoStepPage.REMOVE || flow.pending) return@LaunchedEffect
        val target = removing?.first
        when {
            target == null -> leave()
            !loaded -> {}
            status?.on == false -> finish("Two-step sign-in is off.")
            status?.methods?.none { it.id == target.id } == true -> finish(TwoStepStatus.removedWords(target.kind, on = true))
        }
    }

    // Backup codes nobody has seen yet come before everything else here, whichever page asked for them and wherever
    // the person went while the request was out: the server has made them, and they are shown nowhere else.
    flow.codes?.let { made ->
        // The codes' screen no longer says the step is on: closing it does, once.
        CodesScreen(model, flow, made, email) {
            val turnedOn = !flow.codesReplace
            model.twoStepCodesSeen()
            if (turnedOn) model.notify("Two-step sign-in is on.")
            page = TwoStepPage.MAIN
        }
        return
    }
    when (page) {
        TwoStepPage.ON -> { AuthenticatorScreen(model, AppSetup.ON, onBack = ::leave); return }
        TwoStepPage.REPLACE -> { AuthenticatorScreen(model, AppSetup.REPLACE, onBack = ::leave); return }
        TwoStepPage.ADD_APP -> { AuthenticatorScreen(model, AppSetup.ADD, onBack = ::leave); return }
        TwoStepPage.KEY -> { KeyScreen(model, first = keyFirst, onBack = ::leave); return }
        TwoStepPage.DEVICE -> { DeviceMethodScreen(model, first = deviceFirst, status = status, onBack = ::leave); return }
        TwoStepPage.REMOVE -> removing?.let { (method, last) -> RemoveScreen(model, method, last, onBack = ::leave); return }
        TwoStepPage.CODES -> { NewCodesScreen(model, onBack = ::leave); return }
        TwoStepPage.MAIN -> {}
    }
    AccountPage("Two-step sign-in", onBack) {
        val current = status
        when {
            problem != null -> Column(Modifier.padding(AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                Text(problem.orEmpty(), color = alpine.danger)
                OutlinedButton(onClick = { attempt++ }) { Text("Try again") }
            }
            !loaded -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            current == null -> {}
            else -> {
                fun remove(method: TwoStepStatus.Method) { removing = method to current.last(method); open(TwoStepPage.REMOVE) }
                fun makeDefault(kind: String) {
                    if (moving) return
                    moving = true
                    moveProblem = null
                    model.makeTwoStepDefault(kind) { failure ->
                        moving = false
                        moveProblem = failure
                        if (failure == null) model.notify(TwoStepStatus.defaultSaid(kind))
                    }
                }
                // The state, once: one row, its value at the end.
                SettingValue("Status", if (current.on) "On" else "Off")
                moveProblem?.let { SettingLine(it, danger = true) }

                Subheader(TwoStepStatus.kindWords(TwoStepStatus.WEBAUTHN)) { if (current.isDefault(TwoStepStatus.WEBAUTHN)) DefaultBadge() }
                val keys = current.keys
                if (keys.isEmpty()) SettingLine("Not added")
                for (key in keys) KeyRow(key, current.removeWords(key), onRename = { renaming = key }, onRemove = { remove(key) })
                // Only where this phone can use one for this server; elsewhere the note below says where they are added.
                // "Add another" once there is a key: the row adds to the list, and is not an action on the key above it.
                if (current.canAddKey(passkeys))
                    AccountRow(current.addKeyWords, null, Icons.Outlined.Add, label = if (keys.isEmpty()) "Add passkey or security key" else "Add another passkey or security key") {
                        keyFirst = !current.on; open(TwoStepPage.KEY)
                    }
                if (current.canMakeDefault(TwoStepStatus.WEBAUTHN))
                    AccountRow("Make default", null, Icons.Outlined.CheckCircle, label = "Make passkey or security key the default") { makeDefault(TwoStepStatus.WEBAUTHN) }
                for (line in current.keyNotes(passkeys))
                    Text(line, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1))

                Subheader(TwoStepStatus.kindWords(TwoStepStatus.TOTP)) { if (current.isDefault(TwoStepStatus.TOTP)) DefaultBadge() }
                val app = current.app
                if (app == null) {
                    SettingLine("Not added")
                    // The account's first method turns the step on; beside keys it is one more way to pass it.
                    AccountRow("Add", null, Icons.Outlined.Add, label = "Add authenticator app") { open(if (current.on) TwoStepPage.ADD_APP else TwoStepPage.ON) }
                } else {
                    Column(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalArrangement = Arrangement.Center) {
                        if (current.totpFrozen) Text("Paused", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold, color = alpine.warning)
                        val used = app.latest(::day)
                        if (used.isNotEmpty()) Text(used, style = if (current.totpFrozen) MaterialTheme.typography.bodyMedium else MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
                    }
                    if (current.totpFrozen) Text(
                        "A backup code or your recovery phrase lifts the pause.",
                        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2),
                    )
                    AccountRow("Replace", null, Icons.Outlined.Sync, label = "Replace authenticator app") { open(TwoStepPage.REPLACE) }
                    if (current.canMakeDefault(TwoStepStatus.TOTP))
                        AccountRow("Make default", null, Icons.Outlined.CheckCircle, label = "Make authenticator app the default") { makeDefault(TwoStepStatus.TOTP) }
                    AccountRow(current.removeWords(app), null, Icons.Outlined.Block, danger = true, label = "${current.removeWords(app)} authenticator app") { remove(app) }
                }

                // Approve on another device, only on a server that knows the method: what it is now (On, Off, or that it needs
                // a device this account has none of signed in), then Turn on or Turn off, and Make default. Turning it off is
                // removing it, as for any other method.
                if (current.showsDevice) {
                    val kind = TwoStepStatus.kindWords(TwoStepStatus.DEVICE)
                    Subheader(kind) { if (current.isDefault(TwoStepStatus.DEVICE)) DefaultBadge() }
                    SettingLine(current.deviceValue)
                    val device = current.device
                    if (device == null) {
                        if (current.canTurnOnDevice(ownKey)) AccountRow("Turn on", null, Icons.Outlined.Devices, label = "Turn on $kind") { deviceFirst = !current.on; open(TwoStepPage.DEVICE) }
                    } else {
                        if (current.canMakeDefault(TwoStepStatus.DEVICE))
                            AccountRow("Make default", null, Icons.Outlined.CheckCircle, label = "Make $kind the default") { makeDefault(TwoStepStatus.DEVICE) }
                        AccountRow("Turn off", null, Icons.Outlined.Block, danger = true, label = "Turn off $kind") { remove(device) }
                    }
                }
                if (current.on) {
                    Subheader("Backup codes")
                    SettingLine(current.codesLeft, warning = current.codesLow)
                    AccountRow("New codes", null, Icons.Outlined.Pin) { open(TwoStepPage.CODES) }
                }
            }
        }
        if (current != null && problem == null && events.isNotEmpty()) {
            Subheader("Recent security activity")
            for (event in if (allEvents) events else events.take(5)) {
                Column(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalArrangement = Arrangement.Center) {
                    Text(event.words, style = MaterialTheme.typography.bodyLarge)
                    val detail = listOfNotNull(event.device, minute(context, event.createdAt)).joinToString(" · ")
                    if (detail.isNotEmpty()) Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
            }
            if (events.size > 5) TextButton(onClick = { allEvents = !allEvents }, modifier = Modifier.padding(horizontal = AlpineSpace.S2)) {
                Text(if (allEvents) "Show fewer" else "Show all ${events.size}")
            }
        }
    }

    renaming?.let { key -> RenameKeyDialog(model, key) { renaming = null } }
}

/*
 * A key's name: shown in this list only. No password: any session of the account may change it, and the server
 * checks the name again, in its own words.
 */
@Composable
private fun RenameKeyDialog(model: DriveViewModel, key: TwoStepStatus.Method, onClose: () -> Unit) {
    var name by remember(key.id) { mutableStateOf(key.name.orEmpty()) }
    var error by remember(key.id) { mutableStateOf<String?>(null) }
    var saving by remember(key.id) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = { if (!saving) onClose() },
        title = { Text("Rename passkey or security key") },
        text = {
            Column {
                OutlinedTextField(value = name, onValueChange = { name = it; error = null }, singleLine = true, label = { Text("Name") }, enabled = !saving,
                    isError = error != null, supportingText = error?.let { { Text(it) } })
            }
        },
        confirmButton = {
            TextButton(enabled = !saving, onClick = {
                KeyName.problem(name)?.let { error = it; return@TextButton }
                saving = true
                model.renameTwoStepMethod(key.id, name.trim()) { failure ->
                    saving = false
                    if (failure == null) onClose() else error = failure
                }
            }) { Text(if (saving) "Saving" else "Save name") }
        },
        dismissButton = { TextButton(enabled = !saving, onClick = onClose) { Text("Cancel") } },
    )
}

/* The password, asked again before any change to the step. */
@Composable
private fun ConfirmPassword(password: String, onChange: (String) -> Unit, tried: Boolean, enabled: Boolean) {
    PasswordField(password, onChange, "Password", error = if (tried && password.isEmpty()) "Enter your password." else null, enabled = enabled)
}

@Composable
private fun FormBody(content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    Column(Modifier.padding(horizontal = AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3), content = content)
}

/* The ten codes, shown once: to copy, or to share to wherever the person keeps such things. */
@Composable
private fun BackupCodes(model: DriveViewModel, codes: List<String>, email: String) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    // Out of screenshots, recordings and the recents preview, as the recovery phrase is.
    SecureWindow()
    Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        codes.chunked(2).forEach { pair ->
            Row(horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                for (code in pair) Text(
                    code, style = mono, maxLines = 1,
                    modifier = Modifier.weight(1f).background(alpine.surface, RoundedCornerShape(10.dp))
                        .then(if (alpine.high) Modifier.border(1.dp, alpine.edge, RoundedCornerShape(10.dp)) else Modifier)
                        .padding(horizontal = AlpineSpace.S3, vertical = AlpineSpace.S2),
                )
                if (pair.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
    Text("Each code works once. They aren’t shown again.",
        style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
    Row(horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        OutlinedButton(onClick = {
            // Marked sensitive and cleared two minutes later, as the recovery phrase's copy is (SensitiveClipboard).
            SensitiveClipboard.copy(context, "Backup codes", codes.joinToString("\n"))
            model.notify("Backup codes copied. Cleared from the clipboard in two minutes.")
        }) { Text("Copy") }
        OutlinedButton(onClick = {
            // Best effort, as a link's Send is: the clip marks the note sensitive for a share sheet that copies it, and a
            // copy of it left on the clipboard is cleared like our own. What the receiving app does with it is its own.
            val note = TwoStep.codesNote(codes, email)
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, note).putExtra(Intent.EXTRA_SUBJECT, "HushOS backup codes")
                .apply { clipData = sensitiveClip("HushOS backup codes", note) }
            SensitiveClipboard.watch(context, note)
            context.startActivity(shareChooser(context, send, "Save your backup codes"))
        }) { Text("Share") }
    }
}

/*
 * "Remove my other devices", offered (ticked) whenever a method turns the step on: those devices signed in without it.
 * `line`: what ticking it does; another device that is the method itself stays, and the line says so.
 */
@Composable
private fun OthersOffer(checked: Boolean, onChange: (Boolean) -> Unit, others: Int?, enabled: Boolean, line: String = TotpEnrolment.othersLine(others)) {
    Row(Modifier.fillMaxWidth().toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onChange), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("Remove my other devices", style = MaterialTheme.typography.bodyLarge)
            Text(line, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted)
        }
        Switch(checked = checked, onCheckedChange = null, modifier = Modifier.padding(start = AlpineSpace.S3))
    }
}

/*
 * An authenticator app: turning the step on with one, replacing the one the account has, or adding
 * one beside its passkeys and security keys (`setup`). The password (and the step, once it is on),
 * the key to add to the app, a code from the app to confirm, and, when it turned the step on, the
 * backup codes. The requests run in the view model, which keeps what they made
 * (DriveViewModel.twoStepFlow): this page only shows it, so it can be rebuilt at any moment without
 * losing the key or the codes.
 */
@Composable
private fun AuthenticatorScreen(model: DriveViewModel, setup: AppSetup, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val holder = retain { StepUpHolder(model, StepPurpose.TWO_STEP) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    val replacing = setup == AppSetup.REPLACE
    val first = setup == AppSetup.ON
    val flow = model.twoStepFlow
    val pending = flow.pending || holder.asking
    // Passwords and the code stay in memory, never in saved state (which outlives the process on disk).
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    /* This page's own complaint (no app opened the address); the view model's is the request's. */
    var local by remember { mutableStateOf<String?>(null) }
    val error = local ?: flow.error
    var code by retain { mutableStateOf("") }
    // How many other devices are signed in, for the words only: null until the list answers, or when it doesn't.
    var others by remember { mutableStateOf<Int?>(null) }
    var signOutOthers by rememberSaveable { mutableStateOf(true) }
    val codeReady = code.filterNot { it.isWhitespace() }.let { it.length == 6 && it.all { digit -> digit in '0'..'9' } }

    // Once the step is on, a change to it needs the step from the start: its fields are there when the page opens.
    LaunchedEffect(Unit) { if (first) others = model.otherDevices() else holder.prepare() }
    // The setup ran out and went back to the start: the code typed for the old key goes with it.
    LaunchedEffect(flow.enrolment == null) { if (flow.enrolment == null) { code = ""; tried = false } }

    val enrolment = flow.enrolment
    // Back is held while a request is out, not let through to the page behind: its answer (the key, the codes) is shown once.
    BackHandler { if (!pending) onBack() }
    when {
        enrolment != null -> {
            // The key is a secret until the app is confirmed: out of screenshots and the recents preview.
            SecureWindow()
            AccountPage(if (replacing) "Add your new authenticator app" else "Add your authenticator app", onBack = if (pending) null else onBack) {
                FormBody {
                    enrolment.link?.let { link ->
                        OutlinedButton(onClick = {
                            try {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                            } catch (missing: ActivityNotFoundException) {
                                local = "No app here opened it. Type the key into your authenticator app."
                            }
                        }, modifier = Modifier.fillMaxWidth()) { Text("Open in authenticator app") }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("Or type this key into the app", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                            Text(enrolment.grouped, style = mono)
                        }
                        TextButton(onClick = {
                            SensitiveClipboard.copy(context, "Authenticator key", enrolment.secret)
                            model.notify("Key copied. Cleared from the clipboard in two minutes.")
                        }) { Text("Copy key") }
                    }
                    NoKeyboardLearning {
                        OutlinedTextField(
                            value = code, onValueChange = { typed -> code = typed.filter { it in '0'..'9' || it == ' ' }.take(7); local = null },
                            label = { Text("Code from your authenticator app") }, placeholder = { Text("000000") }, singleLine = true, enabled = !pending,
                            isError = tried && !codeReady, supportingText = if (tried && !codeReady) { { Text("Enter the 6-digit code the app shows.") } } else null,
                            textStyle = mono.copy(letterSpacing = 3.sp),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, autoCorrectEnabled = false),
                            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
                        )
                    }
                    // Offered whenever the step is being turned on, whatever the device list said or didn't. Never when
                    // replacing the app or adding one beside a key: those devices have passed the step already.
                    if (first) OthersOffer(signOutOthers, { signOutOthers = it }, others, enabled = !pending)
                    error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
                    Button(enabled = !pending, onClick = {
                        tried = true
                        if (!codeReady) return@Button
                        local = null
                        // The codes come first and are kept by the view model; the other devices are removed behind them, only
                        // when the step is being turned on with the box ticked (TwoStepFlow.removesOthers).
                        model.confirmAuthenticator(code, setup, signOutOthers, password)
                    }, modifier = Modifier.fillMaxWidth().height(48.dp)) {
                        Text(if (pending) "Checking" else when (setup) { AppSetup.ON -> "Turn on"; AppSetup.REPLACE -> "Replace app"; AppSetup.ADD -> "Add app" })
                    }
                }
            }
        }
        else -> {
            val title = when (setup) { AppSetup.ON -> "Turn on two-step sign-in?"; AppSetup.REPLACE -> "Replace your authenticator app?"; AppSetup.ADD -> "Add an authenticator app?" }
            AccountPage(title, onBack = if (pending) null else onBack) {
                FormBody {
                    ConfirmPassword(password, { password = it; local = null }, tried, enabled = !pending)
                    StepUpFields(holder, enabled = !pending)
                    error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
                    Button(enabled = !pending, onClick = {
                        tried = true
                        if (password.isEmpty()) return@Button
                        // A passkey or security key, when it is the step's way, is asked by this press.
                        scope.withStep(holder, sheet) { twoStep ->
                            local = null
                            tried = false
                            model.startAuthenticator(password, twoStep, holder::failed)
                        }
                    }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (flow.pending) "Checking" else "Continue") }
                }
            }
        }
    }
}

/*
 * A passkey or security key (docs/two-step-design.md 3, 12). First the password (and the step, once it
 * is on); then the key itself, with a name for it if the person wants one. The phone's sheet opens on
 * the press that adds it, never before. A closed sheet sends nothing and the same setup stands; anything
 * the server answers ends the setup (a registration is good for one answer) and goes back to the
 * password with its words. `first`: the account has no method yet, so this key turns the step on, with
 * the backup codes and the offer to remove the other devices, exactly as the authenticator app does.
 */
@Composable
private fun KeyScreen(model: DriveViewModel, first: Boolean, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val holder = retain { StepUpHolder(model, StepPurpose.TWO_STEP) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    val flow = model.twoStepFlow
    // Passwords stay in memory, never in saved state (which outlives the process on disk).
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    /* This page's own complaint (the sheet was closed, a name too long); the view model's is the request's. */
    var local by remember { mutableStateOf<String?>(null) }
    val error = local ?: flow.error
    var name by rememberSaveable { mutableStateOf("") }
    var others by remember { mutableStateOf<Int?>(null) }
    var signOutOthers by rememberSaveable { mutableStateOf(true) }
    /* The phone's sheet is up for the new key. */
    var waiting by remember { mutableStateOf(false) }
    val pending = flow.pending || waiting || holder.asking

    LaunchedEffect(Unit) { if (first) others = model.otherDevices() else holder.prepare() }

    val creation = flow.creation
    // Back is held while a request is out or the sheet is up, not let through to the page behind.
    BackHandler { if (!pending) onBack() }
    if (creation != null) {
        AccountPage("Add your passkey or security key", onBack = if (pending) null else onBack) {
            FormBody {
                OutlinedTextField(
                    value = name, onValueChange = { name = it; local = null }, label = { Text("Name") }, placeholder = { Text("Security key") }, singleLine = true, enabled = !pending,
                    supportingText = { Text("Optional.") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences), modifier = Modifier.fillMaxWidth(),
                )
                if (first) OthersOffer(signOutOthers, { signOutOthers = it }, others, enabled = !pending)
                error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
                Button(enabled = !pending, onClick = {
                    local = null
                    waiting = true
                    // The system's sheet opens here, on this press. Only a key that answered is sent.
                    scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        try {
                            when (val pressed = KeySetup.pressed(creation, name, sheet)) {
                                is KeySetup.Pressed.Stay -> local = pressed.error
                                is KeySetup.Pressed.Send -> model.addKey(pressed.registration, pressed.name, first, signOutOthers, password)
                            }
                        } finally {
                            waiting = false
                        }
                    }
                }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (pending) "Waiting for your key" else if (first) "Add and turn on" else "Add") }
            }
        }
        return
    }
    AccountPage(if (first) "Turn on two-step sign-in?" else "Add a passkey or security key?", onBack = if (pending) null else onBack) {
        FormBody {
            ConfirmPassword(password, { password = it; local = null }, tried, enabled = !pending)
            StepUpFields(holder, enabled = !pending)
            error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
            Button(enabled = !pending, onClick = {
                tried = true
                if (password.isEmpty()) return@Button
                scope.withStep(holder, sheet) { twoStep ->
                    local = null
                    tried = false
                    model.startKey(password, twoStep, holder::failed)
                }
            }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (flow.pending) "Checking" else "Continue") }
        }
    }
}

/*
 * Turning on Approve on another device: the device that is to approve, the password (and the step,
 * once it is on), then one real approval from that device, asked for as at a sign-in. The account's
 * first method (`first`) turns the step on, and its backup codes follow (`CodesScreen`, from the
 * view model).
 *
 * The person says which of their devices approves (`status.approvers`), and only that one is asked:
 * with no method yet every signed-in device looks alike to the server, one that someone else opened
 * with the password among them. None is ever chosen for them, even when there is only one (a
 * device's name and kind are its own words), and until one is Continue only says to choose one.
 *
 * The approval is not enough either. Once that device approved it draws a code and shows it, and
 * this page takes it typed: only someone holding the device they chose can read it. This page shows
 * no code and no QR code of its own and checks nothing: the code goes as typed, the server compares,
 * and one it refuses drops that request, with its words and Ask again (the same device).
 *
 * Turning the step on offers to remove the other devices, ticked, as the authenticator app does:
 * all but this phone and the one that approves, which is the method. The requests run in the view
 * model, which keeps the pending method and the chosen device and follows the request
 * (DriveViewModel.startDevice, askDeviceSetup; DeviceSetupModel): this page only shows them.
 */
@Composable
private fun DeviceMethodScreen(model: DriveViewModel, first: Boolean, status: TwoStepStatus?, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val holder = retain { StepUpHolder(model, StepPurpose.TWO_STEP) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    val flow = model.twoStepFlow
    val pending = flow.pending || holder.asking
    // Passwords stay in memory, never in saved state (which outlives the process on disk).
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    val approvers = status?.approvers.orEmpty()
    // The person's pick, by id. Until there is one nothing is chosen, however short the list.
    var picked by rememberSaveable { mutableStateOf<String?>(null) }
    val chosen = status?.approver(picked)
    var signOutOthers by rememberSaveable { mutableStateOf(true) }

    // Once the step is on it is needed from the start: its fields are there when the page opens.
    LaunchedEffect(Unit) { if (!first) holder.prepare() }
    // Back is held while a request is out, not let through to the page behind: the confirmation may make the backup codes.
    BackHandler { if (!pending) onBack() }
    val asked = flow.approver?.takeIf { flow.device != null }
    AccountPage(asked?.let { StepWords.approveOn(it.shownName) } ?: "Turn on ${TwoStepStatus.kindWords(TwoStepStatus.DEVICE)}?", onBack = if (pending) null else onBack) {
        FormBody {
            val setup = model.deviceSetup
            if (asked != null && setup.ready) {
                // The code typed here turns the method on: out of screenshots, recordings and the recents preview while its field is up.
                SecureWindow()
                // That device approved and shows the code now: typed here, sent as typed, and checked by the server alone.
                CodeField(StepWords.codeOn(asked.shownName), setup.code.typed, setup.code.completions, enabled = !pending, onType = setup.code::type, onComplete = setup.code::complete) { model.confirmDeviceSetup() }
                flow.error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
                Button(enabled = !pending && setup.code.isCode, onClick = { model.confirmDeviceSetup() }, modifier = Modifier.fillMaxWidth().height(48.dp)) {
                    Text(if (flow.pending) "Checking" else if (first) "Turn on" else "Add")
                }
            } else if (asked != null) {
                // Which device to pick up, and nothing else: no QR code and no code here. How it ended (a code the server refused too), with Ask again (the same device).
                DeviceAskPanel(model.setupAsk.phase, inlineAgain = true, enabled = !pending, open = StepWords.askOpen(asked.shownName)) { model.askDeviceSetup() }
                flow.error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
            } else {
                ApproverChoice(approvers, chosen, enabled = !pending, missing = tried && chosen == null) { picked = it.id }
                ConfirmPassword(password, { password = it }, tried, enabled = !pending)
                StepUpFields(holder, enabled = !pending)
                if (first) OthersOffer(signOutOthers, { signOutOthers = it }, others = null, enabled = !pending, line = StepWords.OTHERS_BUT_APPROVER)
                flow.error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
                Button(enabled = !pending, onClick = {
                    tried = true
                    // Without a device chosen to approve the press only says to choose one.
                    if (chosen == null || password.isEmpty()) return@Button
                    // A passkey or security key, when it is the step's way, is asked by this press; so is the chosen device, once the server has the pending method.
                    scope.withStep(holder, sheet) { twoStep ->
                        tried = false
                        model.startDevice(password, twoStep, first, chosen, signOutOthers, holder::failed)
                    }
                }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (flow.pending) "Checking" else "Continue") }
            }
        }
    }
}

/*
 * "Device that will approve": the account's devices that could, as one choice. Each with its name, and its kind and
 * the day it was added as Devices words them. `missing`: Continue was pressed with none chosen.
 */
@Composable
private fun ApproverChoice(approvers: List<TwoStepStatus.Approver>, chosen: TwoStepStatus.Approver?, enabled: Boolean, missing: Boolean, onChoose: (TwoStepStatus.Approver) -> Unit) {
    val alpine = Alpine.colors
    Column(Modifier.fillMaxWidth().selectableGroup()) {
        Text(StepWords.APPROVER_HEADING, style = MaterialTheme.typography.titleSmall, color = alpine.ink, modifier = Modifier.padding(bottom = AlpineSpace.S1).semantics { heading() })
        for (device in approvers) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 56.dp).selectable(selected = device.id == chosen?.id, enabled = enabled, role = Role.RadioButton) { onChoose(device) },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = device.id == chosen?.id, onClick = null, enabled = enabled)
                Column(Modifier.weight(1f).padding(start = AlpineSpace.S3)) {
                    Text(device.shownName, style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
                    val detail = device.detail(::day)
                    if (detail.isNotEmpty()) Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
            }
        }
        if (missing) Text(StepWords.APPROVER_CHOOSE, color = alpine.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
    }
}

/*
 * Removing a method: the password and the step, by any way, the one being removed included. Removing the
 * account's only method (`last`) is turning the step off, and is said so. The page closes from the view
 * model's answer (TwoStepFlow.finished).
 */
@Composable
private fun RemoveScreen(model: DriveViewModel, method: TwoStepStatus.Method, only: Boolean, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val holder = retain { StepUpHolder(model, StepPurpose.TWO_STEP) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    val flow = model.twoStepFlow
    val pending = flow.pending || holder.asking
    // What this removal does: turns the step off. The account's only method as the page opened, or the server's word since.
    val last = only || flow.onlyMethod
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { holder.prepare() }
    // Held while the request is out, not let through to the page behind.
    BackHandler { if (!pending) onBack() }
    // Approve on another device is turned off, never "removed", whether or not it is the last method.
    val device = method.kind == TwoStepStatus.DEVICE
    val title = when {
        last -> "Turn off two-step sign-in?"
        device -> "Turn off ${TwoStepStatus.kindWords(TwoStepStatus.DEVICE)}?"
        method.isApp -> "Remove your authenticator app?"
        else -> "Remove this passkey or security key?"
    }
    AccountPage(title, onBack = if (pending) null else onBack) {
        FormBody {
            when {
                last -> "Your password alone will sign you in. Your backup codes stop working."
                // The title says it all.
                device -> null
                method.isApp -> "Its codes will stop working for sign-in."
                else -> "${method.name ?: "This key"} will stop working for sign-in."
            }?.let { Text(it, style = MaterialTheme.typography.bodyLarge) }
            ConfirmPassword(password, { password = it }, tried, enabled = !pending)
            StepUpFields(holder, enabled = !pending)
            flow.error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
            Button(
                enabled = !pending, colors = ButtonDefaults.buttonColors(containerColor = alpine.dangerFill, contentColor = alpine.onFill),
                onClick = {
                    tried = true
                    if (password.isEmpty()) return@Button
                    // A reply that is lost says so here, and the settings behind this page are read again: they show what is left.
                    scope.withStep(holder, sheet) { twoStep -> model.removeTwoStepMethod(method.id, method.kind, password, twoStep, stepStays = !last, holder::failed) }
                }, modifier = Modifier.fillMaxWidth().height(48.dp),
            ) { Text(if (last || device) { if (flow.pending) "Turning off" else "Turn off" } else if (flow.pending) "Removing" else "Remove") }
        }
    }
}

/* A new set of ten, which replaces the old one: the password and the step. The codes themselves are shown by `CodesScreen`, from the view model. */
@Composable
private fun NewCodesScreen(model: DriveViewModel, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val holder = retain { StepUpHolder(model, StepPurpose.TWO_STEP) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    val flow = model.twoStepFlow
    val pending = flow.pending || holder.asking
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { holder.prepare() }
    // Held while "Making" is out, not let through to the page behind: the codes it makes are shown once.
    BackHandler { if (!pending) onBack() }
    AccountPage("Make new backup codes?", onBack = if (pending) null else onBack) {
        FormBody {
            Text("The codes you have now stop working.", style = MaterialTheme.typography.bodyLarge)
            ConfirmPassword(password, { password = it }, tried, enabled = !pending)
            StepUpFields(holder, enabled = !pending)
            flow.error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
            Button(enabled = !pending, onClick = {
                tried = true
                if (password.isEmpty()) return@Button
                scope.withStep(holder, sheet) { twoStep -> model.newBackupCodes(password, twoStep, holder::failed) }
            }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (flow.pending) "Making" else "Make new codes") }
        }
    }
}

/*
 * The backup codes, once: after turning the step on, or a new set. Drawn from the view model's flow by
 * `TwoStepScreen` itself, so they are found by whoever opens Two-step sign-in next if the page that
 * asked for them was left while the request was out. No way out but Done.
 */
@Composable
private fun CodesScreen(model: DriveViewModel, flow: com.hushos.app.data.account.TwoStepFlow, codes: List<String>, email: String, onDone: () -> Unit) {
    val alpine = Alpine.colors
    BackHandler {}
    AccountPage(if (flow.codesReplace) "Save your new backup codes" else "Save your backup codes", onBack = null) {
        FormBody {
            BackupCodes(model, codes, email)
            if (flow.removing) Text("Removing your other devices", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            if (flow.notRemoved) Text(StepWords.OTHERS_NOT_REMOVED, style = MaterialTheme.typography.bodyMedium, color = alpine.danger)
            Button(onClick = onDone, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Done") }
        }
    }
}
