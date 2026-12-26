package com.hushos.app.ui.account

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.hushos.app.R
import com.hushos.app.data.account.Auth
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Button
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.defaultOrigin
import com.hushos.app.ui.SecondButton
import com.hushos.app.ui.openWebPage
import com.hushos.app.ui.privacyUrl
import com.hushos.app.ui.termsUrl
import com.hushos.tokens.AlpineSpace

private fun hostOf(origin: String) = runCatching { java.net.URI(origin).host }.getOrNull() ?: origin.substringAfter("://")

/*
 * Sign in, and the first thing a new phone shows: the mark, two fields with an eye on the
 * password, and the two ways in, to an account or to a new one. No claims about keys. Errors
 * sit on the field they are about; a dropped connection says so. The server's address is
 * behind the gear, for self-hosted HushOS only, and sign-in names the server once it isn't
 * the usual one.
 */
@Composable
fun SignInScreen(model: DriveViewModel, state: DriveState) {
    val alpine = Alpine.colors
    var email by rememberSaveable { mutableStateOf("") }
    // In memory only: saved state is written to disk when the process is put away.
    var password by retain { mutableStateOf("") }
    var pending by rememberSaveable { mutableStateOf(false) }
    var emailError by rememberSaveable { mutableStateOf<String?>(null) }
    var passwordError by rememberSaveable { mutableStateOf<String?>(null) }
    var error by rememberSaveable { mutableStateOf<String?>(null) }
    var showPassword by rememberSaveable { mutableStateOf(false) }
    var editingOrigin by rememberSaveable { mutableStateOf(false) }
    val context = LocalContext.current
    val custom = state.origin.trimEnd('/') != defaultOrigin().trimEnd('/')

    fun submit() {
        if (pending) return
        val address = email.trim()
        emailError = if (!address.contains("@")) "Enter your email address." else null
        passwordError = if (password.isEmpty()) "Enter your password." else null
        error = null
        if (emailError != null || passwordError != null) return
        pending = true
        model.signIn(address, password) { failure ->
            pending = false
            when (failure) {
                null -> password = ""
                Auth.MISMATCH -> passwordError = failure
                else -> error = failure
            }
        }
    }

    // The account's second step, after the password. Back from it, the password is asked for again (nothing of the
    // old one is kept), with why if the step ended.
    state.step?.let { challenge -> SignInStepScreen(model, challenge); return }
    // The account a reset just recovered: its address, filled in for the sign-in that follows the new words.
    LaunchedEffect(state.signInEmail) { state.signInEmail?.let { address -> email = address; emailError = null; model.clearSignInEmail() } }
    LaunchedEffect(state.stepNotice) {
        state.stepNotice?.let { said -> password = ""; error = said.ifEmpty { null }; model.clearStepNotice() }
    }
    // Self-hosting › Server address, from the gear: a screen of its own, as on iOS.
    if (editingOrigin) { SelfHostingScreen(model, state, signedIn = false) { editingOrigin = false }; return }
    // In the lock screen's place, what is on its way would sign in all the same, and turn the lock off.
    BackHandler(pending && model.byPassword) {}
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6),
        verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3),
    ) {
        Row(Modifier.fillMaxWidth().padding(top = AlpineSpace.S2), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            // White on black; in the dark, black on white (DESIGN.md, Logo).
            Box(Modifier.size(44.dp).background(if (alpine.dark) Color.White else Color.Black, RoundedCornerShape(13.dp)), contentAlignment = Alignment.Center) {
                Image(painterResource(R.drawable.brand_mark), null, Modifier.height(26.dp), colorFilter = ColorFilter.tint(if (alpine.dark) Color.Black else Color.White))
            }
            // The gear, for self-hosted HushOS only, so nobody else has to read an address. Its glyph ends at the page's edge.
            IconButton(onClick = { editingOrigin = true }, modifier = Modifier.offset(x = 12.dp)) {
                Icon(Icons.Outlined.Settings, contentDescription = "Self-hosting", tint = alpine.inkMuted)
            }
        }
        Text("Sign in to HushOS", style = MaterialTheme.typography.headlineLarge, modifier = Modifier.semantics { heading() })
        if (custom) Text("Signing in to ${hostOf(state.origin)}", style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
        if (state.linkWaiting) Text("Sign in to open the link you followed.", style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
        Spacer(Modifier.height(AlpineSpace.S2))
        error?.let { said ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(said, color = alpine.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f, fill = false))
                // Said for the server's 426 alone (Auth.post).
                if (said == com.hushos.app.data.platform.Problems.UPDATE) TextButton(onClick = model::openStore) { Text("Update") }
            }
        }
        OutlinedTextField(
            value = email, onValueChange = { email = it; emailError = null }, label = { Text("Email") }, placeholder = { Text("name@example.com") },
            singleLine = true, enabled = !pending, isError = emailError != null, supportingText = emailError?.let { { Text(it) } },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = password, onValueChange = { password = it; passwordError = null }, label = { Text("Password") }, singleLine = true, enabled = !pending,
            isError = passwordError != null, supportingText = passwordError?.let { { Text(it) } },
            visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
            trailingIcon = {
                IconButton(onClick = { showPassword = !showPassword }) {
                    Icon(if (showPassword) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility, contentDescription = if (showPassword) "Hide password" else "Show password")
                }
            },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(onGo = { submit() }),
            modifier = Modifier.fillMaxWidth(),
        )
        Button(onClick = ::submit, enabled = !pending, modifier = Modifier.fillMaxWidth().padding(top = AlpineSpace.S2).heightIn(min = 48.dp)) {
            Text(if (pending) "Signing in…" else "Sign in")
        }
        // Sign-up runs here in the app, against the server above (SignupScreen); nothing on the way names plans or prices.
        // From a file picker it and recovery run in the app's own screens, where their emailed links open and the new words are shown.
        // Not in the lock screen's place: somebody is signed in, and its emailed link would be refused.
        val signUpInApp = LocalSignUpInApp.current
        if (!model.byPassword) SecondButton(onClick = signUpInApp ?: model::startSignup, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
            Text(if (signUpInApp == null) "Create an account" else "Create an account in the HushOS app")
        }
        val recoverInApp = LocalRecoverInApp.current
        TextButton(onClick = recoverInApp ?: { model.startRecovery(email) }, modifier = Modifier.align(Alignment.CenterHorizontally)) {
            Text(if (recoverInApp == null) "Forgot your password?" else "Recover your account in the HushOS app")
        }
        // The server's privacy policy and terms, before anyone signs in: at the foot, or after the rest when that is taller.
        Spacer(Modifier.weight(1f))
        Row(Modifier.align(Alignment.CenterHorizontally).padding(bottom = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { openWebPage(context, privacyUrl(state.origin)) }) { Text("Privacy policy") }
            TextButton(onClick = { openWebPage(context, termsUrl(state.origin)) }) { Text("Terms") }
        }
    }
}
