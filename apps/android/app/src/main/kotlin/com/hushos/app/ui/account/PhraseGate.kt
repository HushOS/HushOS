package com.hushos.app.ui.account

import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.hushos.app.data.account.PhraseCheck
import com.hushos.app.data.account.PhraseAskWords
import com.hushos.app.data.account.ScreenLockAnswer
import com.hushos.app.data.platform.Problems
import com.hushos.app.ui.Alpine
import com.hushos.tokens.AlpineSpace
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

/*
 * The phone's own check: a face or a finger, or the PIN, pattern or password that unlocks it. The system's prompt, which
 * draws itself over the app; nothing of the face or finger reaches HushOS. Weak biometrics (most face unlocks) count: it
 * guards what is on screen, no key hangs on it.
 */
internal object ScreenLock {
    suspend fun ask(context: Context, title: String): ScreenLockAnswer {
        // No PIN, pattern or password on the phone: there is nothing to ask with.
        if (context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure != true) return ScreenLockAnswer.UNAVAILABLE
        return suspendCancellableCoroutine { waiting ->
            val answered = object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) { if (waiting.isActive) waiting.resume(ScreenLockAnswer.PASSED) }
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) { if (waiting.isActive) waiting.resume(answer(errorCode)) }
            }
            val cancel = CancellationSignal()
            waiting.invokeOnCancellation { cancel.cancel() }
            try {
                BiometricPrompt.Builder(context).setTitle(title).apply {
                    if (Build.VERSION.SDK_INT >= 30) setAllowedAuthenticators(Authenticators.BIOMETRIC_WEAK or Authenticators.DEVICE_CREDENTIAL)
                    else @Suppress("DEPRECATION") setDeviceCredentialAllowed(true)
                }.build().authenticate(cancel, context.mainExecutor, answered)
            } catch (error: RuntimeException) {
                android.util.Log.w("HushOS", "the phone's check could not be shown: ${error.javaClass.name}")
                if (waiting.isActive) waiting.resume(ScreenLockAnswer.UNAVAILABLE)
            }
        }
    }

    /*
     * What an ended prompt means. Dismissed, timed out or too many wrong tries is a no. What says the phone can't check at
     * all leads to the password instead, so a broken sensor shuts nobody out.
     */
    fun answer(error: Int): ScreenLockAnswer = when (error) {
        BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE, BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT, BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS,
        BiometricPrompt.BIOMETRIC_ERROR_NO_DEVICE_CREDENTIAL, BiometricPrompt.BIOMETRIC_ERROR_VENDOR,
        BiometricPrompt.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED -> ScreenLockAnswer.UNAVAILABLE
        else -> ScreenLockAnswer.REFUSED
    }
}

/*
 * Keeps `check` in step with the app: it asks when the page is in front, and the words go when the app leaves the screen
 * (a rotation is not leaving). `inFront` is false while the three-word check covers the words.
 */
@Composable
internal fun PhraseGate(check: PhraseCheck<*>, inFront: Boolean) {
    val activity = LocalActivity.current
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { if (activity?.isChangingConfigurations != true) check.away() }
    DisposableEffect(check) { onDispose { if (activity?.isChangingConfigurations != true) check.leave() } }
    val state by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val ready = inFront && state == Lifecycle.State.RESUMED
    LaunchedEffect(ready, check) { if (ready) check.present() }
}

/* What stands where the words will: the wait, the button that asks again, or the password on a phone that can't check. */
@Composable
internal fun PhraseAsk(check: PhraseCheck<*>, state: PhraseCheck.State<*>) {
    when (state) {
        is PhraseCheck.State.Closed -> Button(onClick = check::ask, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(PhraseAskWords.SHOW) }
        is PhraseCheck.State.Password -> {
            var typed by retain { mutableStateOf("") }
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                PasswordField(typed, { typed = it }, "Password", error = state.error?.let { Problems.say(it, Problems.SERVER) }, enabled = !state.pending, onGo = { check.answer(typed) })
                Button(enabled = !state.pending && typed.isNotEmpty(), onClick = { check.answer(typed) }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(PhraseAskWords.SHOW) }
            }
        }
        PhraseCheck.State.Failed -> Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
            Text("Your recovery phrase didn’t open. Try again.", color = Alpine.colors.danger)
            Button(onClick = check::retry) { Text("Try again") }
        }
        else -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
    }
}
