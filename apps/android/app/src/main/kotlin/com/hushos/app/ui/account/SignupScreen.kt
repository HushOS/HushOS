package com.hushos.app.ui.account

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.SignupRules
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.SecureWindow
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.defaultOrigin
import com.hushos.app.ui.openWebPage
import com.hushos.app.ui.privacyUrl
import com.hushos.app.ui.termsUrl
import com.hushos.tokens.AlpineSpace
import kotlin.math.PI
import kotlin.math.sin

/*
 * Create an account, in the app, with the web's steps and words (apps/web routes/register): the email, the code it
 * brings (or its link, which opens here), then a name and a password. The rules are SignupFlow's. Signed in, the
 * recovery kit comes next (FirstKitScreen), and Drive opens once it is kept. No plans, prices or invite codes anywhere
 * here: those stay on the web.
 */
@Composable
fun SignupScreen(model: DriveViewModel, state: DriveState) {
    val flow = model.signup ?: return
    BackHandler(onBack = model::signupBack)
    // Kept over the steps: back from the code, the address is there to be put right.
    var email by rememberSaveable { mutableStateOf("") }
    Column(Modifier.fillMaxSize().background(Alpine.colors.ground).safeDrawingPadding().imePadding()) {
        DestinationBar("", onBack = if (flow.step == SignupFlow.Step.OpeningLink || flow.creating) null else model::signupBack)
        // A page slides in from the side it lies on: ahead from the right, back from the left.
        AnimatedContent(
            flow.step, contentKey = { it::class }, label = "sign-up",
            transitionSpec = {
                val ahead = if (place(targetState) < place(initialState)) -1 else 1
                if (place(targetState) == place(initialState)) fadeIn(tween(200)) togetherWith fadeOut(tween(200))
                else (slideInHorizontally(tween(320)) { it * ahead } + fadeIn(tween(200))) togetherWith (slideOutHorizontally(tween(320)) { -it * ahead } + fadeOut(tween(200)))
            },
        ) { step ->
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S8),
                verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4),
            ) {
                when (step) {
                    SignupFlow.Step.Email -> SignupEmail(model, state, flow, email) { email = it }
                    SignupFlow.Step.Code -> SignupCode(model, flow)
                    SignupFlow.Step.Inbox -> SignupInbox(model, flow)
                    SignupFlow.Step.OpeningLink -> {
                        FlowHeading("Checking your link…", null)
                        CircularProgressIndicator(Modifier.size(20.dp).semantics { contentDescription = "Checking your link"; liveRegion = LiveRegionMode.Polite }, strokeWidth = 2.dp)
                    }
                    is SignupFlow.Step.LinkFailed -> {
                        val problem = SignupLinkProblem.of(step.why)
                        SignupHeader(2, problem.title, AnnotatedString(problem.detail))
                        Button(onClick = { flow.leave() }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Send a new link") }
                    }
                    is SignupFlow.Step.Details -> key(flow.form) { SignupDetails(model, flow, step.enrollment) }
                    SignupFlow.Step.Created -> {
                        SignupHeader(null, "Your account is ready", AnnotatedString("Sign in with your new password. You’ll save your recovery kit next."))
                        Button(onClick = model::leaveSignup, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Sign in") }
                    }
                    SignupFlow.Step.Kit -> {}
                }
            }
        }
    }
}

private fun place(step: SignupFlow.Step): Int = when (step) {
    SignupFlow.Step.Email -> 0
    SignupFlow.Step.Code, SignupFlow.Step.Inbox, SignupFlow.Step.OpeningLink, is SignupFlow.Step.LinkFailed -> 1
    is SignupFlow.Step.Details -> 2
    SignupFlow.Step.Created, SignupFlow.Step.Kit -> 3
}

private fun hostOf(origin: String) = runCatching { java.net.URI(origin).host }.getOrNull() ?: origin.substringAfter("://")

/* The page's name and its line, under where the sign-up stands of its four steps (none for a kit shown at a later sign-in). */
@Composable
internal fun SignupHeader(step: Int?, title: String, text: AnnotatedString?) {
    val alpine = Alpine.colors
    Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2), modifier = Modifier.padding(top = AlpineSpace.S1)) {
        if (step != null) Row(
            Modifier.fillMaxWidth().padding(bottom = AlpineSpace.S3).clearAndSetSemantics { contentDescription = "Step $step of 4" },
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (part in 1..4) Box(Modifier.weight(1f).height(4.dp).background(if (part <= step) alpine.primary else alpine.ink.copy(alpha = 0.14f), CircleShape))
        }
        Text(title, style = MaterialTheme.typography.headlineLarge, color = alpine.ink, modifier = Modifier.semantics { heading() })
        text?.let { Text(it, style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted) }
    }
}

/* `address` in ink among the muted words. */
@Composable
private fun naming(before: String, address: String, after: String = "") = buildAnnotatedString {
    append(before)
    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = Alpine.colors.ink)) { append(address) }
    append(after)
}

/* What went wrong or just happened, over the page; read out when it appears. */
@Composable
private fun Said(text: String, danger: Boolean = true) {
    if (text.isNotEmpty()) Box(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) { FlowNote(text, danger) }
}

/* Said of the page itself, neither a failure nor a success. */
@Composable
private fun Remark(text: String) {
    if (text.isNotEmpty()) Text(text, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.ink,
        modifier = Modifier.fillMaxWidth().background(Alpine.colors.surface, RoundedCornerShape(10.dp)).padding(AlpineSpace.S3).semantics { liveRegion = LiveRegionMode.Polite })
}

// 1. The email

@Composable
private fun ColumnScope.SignupEmail(model: DriveViewModel, state: DriveState, flow: SignupFlow, email: String, onEmail: (String) -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    var tried by rememberSaveable { mutableStateOf(false) }
    val pending = flow.doing == SignupFlow.Doing.SENDING
    val problem = SignupRules.email(email).takeIf { tried }
    fun send() {
        tried = true
        if (!pending && SignupRules.email(email) == null) model.sendSignupEmail(email)
    }
    val on = if (state.origin.trimEnd('/') != defaultOrigin().trimEnd('/')) "\nOn ${hostOf(state.origin)}" else ""
    SignupHeader(1, "Create your account", AnnotatedString("We’ll email you a code.$on"))
    Said(flow.failed)
    OutlinedTextField(
        // Fixed while its email is on the way: the next page names the address sent to.
        email, onEmail, label = { Text("Email") }, placeholder = { Text("name@example.com") }, singleLine = true, enabled = !pending,
        isError = problem != null, supportingText = problem?.let { { Text(it) } },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Go, autoCorrectEnabled = false),
        keyboardActions = KeyboardActions(onGo = { send() }),
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.EmailAddress },
    )
    Button(onClick = ::send, enabled = !pending, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text(if (pending) "Sending…" else "Continue") }
    // The two names open the server's own pages (the app=1 pages, which link to nothing that sells).
    val link = TextLinkStyles(SpanStyle(color = alpine.primary, textDecoration = TextDecoration.Underline))
    Text(
        buildAnnotatedString {
            append("By continuing you agree to the ")
            withLink(LinkAnnotation.Url(termsUrl(state.origin), link) { openWebPage(context, termsUrl(state.origin)) }) { append("Terms") }
            append(" and ")
            withLink(LinkAnnotation.Url(privacyUrl(state.origin), link) { openWebPage(context, privacyUrl(state.origin)) }) { append("Privacy Policy") }
            append(".")
        },
        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
    )
    TextButton(onClick = model::leaveSignup, enabled = !pending, modifier = Modifier.align(Alignment.CenterHorizontally)) { Text("Already have an account? Sign in") }
}

// 2. The code, or the link

@Composable
private fun SignupCode(model: DriveViewModel, flow: SignupFlow) {
    SignupHeader(2, "Enter the code", naming("We sent it to ", flow.address, ". The link in that email works too."))
    if (flow.resent) Said("New code sent to ${flow.address}.", danger = false)
    Said(flow.failed)
    CodeField(flow, onType = model::typeSignupCode, onGo = { model.checkSignupCode() })
    if (flow.wrong.isNotEmpty()) Text(flow.wrong, color = Alpine.colors.danger, style = MaterialTheme.typography.bodyMedium)
    if (flow.failed.isNotEmpty() && flow.code.length == SignupFlow.DIGITS)
        Button(onClick = { model.checkSignupCode() }, enabled = flow.doing == null, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Try again") }
    EmailAgain(model, flow, "Send a new code")
}

/* Another email, or another address; under the code and under the inbox. */
@Composable
private fun EmailAgain(model: DriveViewModel, flow: SignupFlow, send: String) {
    // Side by side, one under the other when the text is too large for that.
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        TextButton(enabled = flow.doing == null, onClick = { model.sendSignupEmailAgain() }) { Text(if (flow.doing == SignupFlow.Doing.SENDING) "Sending…" else send) }
        TextButton(onClick = { flow.leave() }) { Text("Use another email") }
    }
    Text("Not there? Check your spam folder.", style = MaterialTheme.typography.bodySmall, color = Alpine.colors.inkMuted)
}

/*
 * Six cells over one field: the keyboard offers the code, a paste keeps its digits, and TalkBack meets a single field.
 * The field's own text is see-through, never left out, or none of that would reach it.
 */
@Composable
private fun CodeField(flow: SignupFlow, onType: (String) -> Unit, onGo: () -> Unit) {
    val alpine = Alpine.colors
    val haptics = LocalHapticFeedback.current
    val focus = remember { FocusRequester() }
    var focused by remember { mutableStateOf(false) }
    val checking = flow.doing == SignupFlow.Doing.CHECKING
    // Side to side and back, once a refusal; only for those said while this page is up.
    val shake = remember { Animatable(0f) }
    var shaken by remember { mutableStateOf(flow.refusals) }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(flow.refusals) {
        if (flow.refusals == shaken) return@LaunchedEffect
        shaken = flow.refusals
        haptics.performHapticFeedback(HapticFeedbackType.Reject)
        shake.snapTo(0f)
        shake.animateTo(1f, tween(360, easing = LinearEasing))
    }
    LaunchedEffect(flow.right) { if (flow.right) haptics.performHapticFeedback(HapticFeedbackType.Confirm) }
    val settled by animateFloatAsState(if (flow.right) 1.04f else 1f, tween(260), label = "right")
    BasicTextField(
        // The cursor is always after the last digit: the cells show no other place for it.
        TextFieldValue(flow.code, TextRange(flow.code.length)), { onType(it.text) },
        textStyle = TextStyle(color = Color.Transparent), cursorBrush = SolidColor(Color.Transparent), singleLine = true,
        // Digits, but no password: the number keyboard that offers a code, not the one that hides what is typed.
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Go), keyboardActions = KeyboardActions(onGo = { onGo() }),
        modifier = Modifier.fillMaxWidth().focusRequester(focus).onFocusChanged { focused = it.isFocused }
            .graphicsLayer { translationX = (sin(shake.value * PI * 6) * 8).toFloat() * density }
            .semantics {
                contentType = ContentType.SmsOtpCode
                contentDescription = "Code from the email"
                if (checking) stateDescription = "Checking the code"
                if (flow.wrong.isNotEmpty()) error(flow.wrong)
                liveRegion = LiveRegionMode.Polite
            },
        decorationBox = { inner ->
            Box {
                Row(Modifier.fillMaxWidth().alpha(if (checking && !flow.right) 0.6f else 1f).clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    for (at in 0 until SignupFlow.DIGITS) {
                        val next = focused && !checking && at == flow.code.length.coerceAtMost(SignupFlow.DIGITS - 1)
                        val edge = when { flow.right -> alpine.success; flow.wrong.isNotEmpty() -> alpine.danger; next -> alpine.primary; else -> alpine.field }
                        Box(
                            Modifier.weight(1f).heightIn(min = 58.dp).scale(settled).background(alpine.surface, RoundedCornerShape(8.dp))
                                .border(if (next || flow.right) 2.dp else 1.dp, edge, RoundedCornerShape(8.dp)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(flow.code.getOrNull(at)?.toString().orEmpty(), color = if (flow.right) alpine.success else alpine.ink, maxLines = 1, textAlign = TextAlign.Center,
                                style = MaterialTheme.typography.headlineSmall.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold))
                        }
                    }
                }
                Box(Modifier.matchParentSize(), contentAlignment = Alignment.CenterStart) { inner() }
            }
        },
    )
}

/* Only the link will do: the server sent no code, or the code was given up on. */
@Composable
private fun SignupInbox(model: DriveViewModel, flow: SignupFlow) {
    SignupHeader(2, "Check your inbox", naming("We sent a link to ", flow.address, ". Open it to carry on."))
    Remark(flow.note)
    if (flow.resent) Said("New link sent to ${flow.address}.", danger = false)
    Said(flow.failed)
    EmailAgain(model, flow, "Send a new link")
}

// 3. The name and password

/* The password is retained in memory through a rotation, never in saved state. Typed once: Show is written out beside it, as on the web. */
@Composable
private fun SignupDetails(model: DriveViewModel, flow: SignupFlow, enrollment: Auth.SignupEnrollment) {
    var name by rememberSaveable { mutableStateOf("") }
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    val nameError = SignupRules.name(name)
    val passwordError = SignupRules.password(password)
    SecureWindow()
    fun submit() {
        tried = true
        if (nameError == null && passwordError == null && !flow.creating) model.createAccount(name.trim(), password)
    }
    SignupHeader(3, "Your name and password", naming("Your email is confirmed: ", enrollment.email))
    Remark(flow.note)
    Said(flow.refused)
    OutlinedTextField(
        name, { name = it }, label = { Text("Name") }, singleLine = true, enabled = !flow.creating,
        isError = tried && nameError != null, supportingText = { Text(if (tried && nameError != null) nameError else "Shown to people you share with.") },
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Next),
        modifier = Modifier.fillMaxWidth(),
    )
    PasswordField(password, { password = it }, "Password", enabled = !flow.creating, says = true,
        error = if (tried) passwordError else null, onGo = ::submit, note = { StrengthNote(password) })
    Button(enabled = !flow.creating, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), onClick = ::submit) { Text(if (flow.creating) "Creating your account…" else "Create account") }
}
