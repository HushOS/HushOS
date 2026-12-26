package com.hushos.app.ui.account

import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.retain.RetainedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.hushos.app.data.account.PhraseCheck
import com.hushos.app.data.account.PhraseAskWords
import com.hushos.app.data.account.ScreenLockAnswer
import com.hushos.app.data.platform.Problems
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Button
import com.hushos.tokens.AlpineSpace
import java.io.File
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

/*
 * The phone's own check: a face or a finger, or the PIN, pattern or password that unlocks it. The system's prompt, which
 * draws itself over the app; nothing of the face or finger reaches HushOS. Weak biometrics (most face unlocks) count where it
 * guards what is on screen. With `key`, which the Keystore then lets answer once (App lock), only strong ones do.
 */
internal object ScreenLock {
    suspend fun ask(context: Context, title: String, key: BiometricPrompt.CryptoObject? = null): ScreenLockAnswer {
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
                val prompt = BiometricPrompt.Builder(context).setTitle(title)
                    .setAllowedAuthenticators((if (key == null) Authenticators.BIOMETRIC_WEAK else Authenticators.BIOMETRIC_STRONG) or Authenticators.DEVICE_CREDENTIAL).build()
                if (key == null) prompt.authenticate(cancel, context.mainExecutor, answered) else prompt.authenticate(key, cancel, context.mainExecutor, answered)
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
 * Has `check` ask when the page is in front; the words go by themselves when the app leaves the screen (Foreground), and
 * with the page. `inFront` is false while the three-word check covers the words.
 */
@Composable
internal fun PhraseGate(check: PhraseCheck<*>, inFront: Boolean) {
    // The page went for good (not a rotation or a fold), or another check took this one's place.
    RetainedEffect(check) { onRetire { check.leave() } }
    val state by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val ready = inFront && state == Lifecycle.State.RESUMED
    // An answer can come after the app is back in front (`asks` again), so that starts it too.
    val now by check.state.collectAsState()
    val asks = (now as? PhraseCheck.State.Closed)?.asks == true
    LaunchedEffect(ready, asks, check) { if (ready) check.present() }
}

/* The kit file is on this phone only while the page it is saved from is: gone with the page, but not with a rotation or a fold, when the app picked in the share sheet may not have read it yet. */
@Composable
internal fun KitFileWithPage(context: Context) {
    // Found out here: the effect outlives the activity it began in, and must not hold on to it.
    val kit = File(context.applicationContext.cacheDir, "kit")
    RetainedEffect(Unit) { onRetire { kit.deleteRecursively() } }
}

/* What stands where the words will: the wait, the button that asks again, or the password on a phone that can't check. */
@Composable
internal fun PhraseAsk(check: PhraseCheck<*>, state: PhraseCheck.State<*>) {
    when (state) {
        is PhraseCheck.State.Closed -> Button(onClick = check::ask, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(PhraseAskWords.SHOW) }
        is PhraseCheck.State.Password -> {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                PasswordField(check.typed, { check.typed = it }, "Password", error = state.error?.let { Problems.say(it, Problems.SERVER) }, enabled = !state.pending, onGo = check::answer)
                Button(enabled = !state.pending && check.typed.isNotEmpty(), onClick = check::answer, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(PhraseAskWords.SHOW) }
            }
        }
        PhraseCheck.State.Failed -> Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
            Text("Your recovery phrase didn’t open. Try again.", color = Alpine.colors.danger)
            Button(onClick = check::retry) { Text("Try again") }
        }
        else -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
    }
}
