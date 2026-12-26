package com.hushos.app.ui.account

import android.content.Context
import android.hardware.biometrics.BiometricPrompt
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.hushos.app.R
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.account.LockAfter
import com.hushos.app.data.account.LockKeyRead
import com.hushos.app.data.account.LockKeystore
import com.hushos.app.data.account.LockName
import com.hushos.app.data.account.StepPurpose
import com.hushos.app.data.account.name
import com.hushos.app.data.drive.Shared
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Button
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/* The phone's own check for the app lock's key: the system's prompt, which lets the Keystore answer once. */
internal object LockPrompt {
    const val UNLOCK = "Unlock HushOS"
    const val TURN_ON = "Turn on App lock"
    const val TURN_OFF = "Turn off App lock"

    suspend fun read(context: Context, lock: LockName, title: String): LockKeyRead =
        LockKeystore.read(lock) { mac -> ScreenLock.ask(context, title, BiometricPrompt.CryptoObject(mac)) }

    /* For the lock that is on. None to be read just now is asked again: nothing is given up for it. */
    suspend fun read(context: Context, title: String): Pair<LockName?, LockKeyRead> {
        val lock = withContext(Dispatchers.IO) { Shared.lockedDevice(context)?.name } ?: return null to LockKeyRead.Refused
        return lock to read(context, lock, title)
    }
}

/*
 * HushOS locked: nothing of the account behind it, and two ways on. It has the phone ask by itself once, as it appears and each
 * time the person comes back to it, and after that when they ask.
 */
@Composable
internal fun LockScreen(model: DriveViewModel) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var asking by remember { mutableStateOf(false) }
    var gone by rememberSaveable { mutableStateOf(false) }
    var discarding by rememberSaveable { mutableStateOf(false) }
    val instead = { if (model.unsaved) discarding = true else model.signInInstead() }
    suspend fun unlock() {
        if (asking) return
        asking = true
        try { gone = model.unlock() == LockKeyRead.Gone } finally { asking = false }
    }
    // Only once the app is in front: it locked while away, and the prompt belongs to whoever opens it. The prompt itself only pauses it.
    var due by remember { mutableStateOf(true) }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { due = true }
    val at by lifecycle.currentStateFlow.collectAsState()
    LaunchedEffect(at) {
        if (at != Lifecycle.State.RESUMED || !due) return@LaunchedEffect
        due = false
        if (!gone) scope.launch { unlock() }
    }
    if (discarding) AlertDialog(
        onDismissRequest = { discarding = false },
        title = { Text("Discard your changes?") },
        text = { Text("What you haven’t saved will be lost.") },
        confirmButton = { TextButton(onClick = { discarding = false; model.signInInstead(discarding = true) }) { Text("Discard", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { discarding = false }) { Text("Cancel") } },
    )
    Box(Modifier.fillMaxSize().background(alpine.ground).safeDrawingPadding(), contentAlignment = Alignment.Center) {
        Column(
            Modifier.widthIn(max = 360.dp).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3),
        ) {
            // White on black; in the dark, black on white (DESIGN.md, Logo).
            Box(Modifier.padding(bottom = AlpineSpace.S6).size(72.dp).background(if (alpine.dark) Color.White else Color.Black, RoundedCornerShape(21.dp)), contentAlignment = Alignment.Center) {
                Image(painterResource(R.drawable.brand_mark), "HushOS", Modifier.height(42.dp), colorFilter = ColorFilter.tint(if (alpine.dark) Color.Black else Color.White))
            }
            if (gone) {
                Text("This phone can’t unlock HushOS any more. Sign in with your password.", style = MaterialTheme.typography.bodyLarge, color = alpine.ink,
                    textAlign = TextAlign.Center, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                Button(onClick = instead, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Use your password") }
            } else {
                Button(enabled = !asking, onClick = { scope.launch { unlock() } }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Unlock") }
                TextButton(enabled = !asking, onClick = instead, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Use your password") }
            }
        }
    }
}

private val LockAfter.words: String get() = if (minutes == 0) "At once" else if (minutes == 1) "After 1 minute" else "After $minutes minutes"

/*
 * Settings › Sign-in and security › App lock (docs/phone-lock-design.md 8): the switch, and how long HushOS may be away before
 * it asks. Turning it on proves first that the person could sign in again: with the phone's screen lock turned off, that is the
 * only way back.
 */
@Composable
internal fun AppLockScreen(model: DriveViewModel, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state by AppLock.state.collectAsState()
    val on = state != AppLock.State.OFF
    // Looked at whenever the page is back in front: the phone's own settings may have changed it.
    var canAsk by remember { mutableStateOf(LockKeystore.canAsk(context)) }
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    LaunchedEffect(lifecycle) { if (lifecycle == Lifecycle.State.RESUMED) canAsk = LockKeystore.canAsk(context) }
    var after by remember { mutableStateOf(Shared.lockAfter(context)) }
    var asking by rememberSaveable { mutableStateOf(false) }
    var step by rememberSaveable { mutableStateOf(TurnOn.NOT) }
    /* The phrase was asked for already: left unchecked, turning on ends there. */
    var words by rememberSaveable { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var readable by remember { mutableStateOf(emptyList<com.hushos.app.data.drive.Offline.Entry>()) }

    when (step) {
        TurnOn.WORDS -> { PhraseScreen(model, fresh = false) { step = TurnOn.LOOK }; return }
        TurnOn.PROOF -> { ProveSignIn(model, onBack = { step = TurnOn.NOT }, onAgain = { step = TurnOn.LOOK }) { step = TurnOn.NOT }; return }
        else -> {}
    }
    LaunchedEffect(step) {
        if (step != TurnOn.LOOK) return@LaunchedEffect
        val left = model.readableKept()
        if (left == null) { model.notify("Files kept on this phone couldn’t be checked. Restart HushOS and try again."); step = TurnOn.NOT; return@LaunchedEffect }
        if (left.isNotEmpty()) { readable = left; step = TurnOn.NOT; return@LaunchedEffect }
        step = when (model.wordsBeforeAppLock()) {
            true -> if (words) TurnOn.NOT else TurnOn.WORDS.also { words = true }
            false -> TurnOn.PROOF
            null -> { model.notify("Couldn’t reach HushOS. Check your connection and try again."); TurnOn.NOT }
        }
    }
    AccountPage("App lock", onBack) {
        SettingsGroup {
            SwitchRow("App lock", checked = on, enabled = !busy && step == TurnOn.NOT && (on || canAsk)) { turned ->
                if (turned) asking = true else {
                    busy = true
                    scope.launch { try { model.turnOffAppLock() } finally { busy = false } }
                }
            }
        }
        if (!on && !canAsk) SettingsNote("Set a screen lock on this phone first")
        if (on) SettingsGroup("Ask again") {
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                for (one in LockAfter.entries) androidx.compose.foundation.layout.Row(
                    Modifier.settingsRow(Modifier.selectable(selected = one == after, role = Role.RadioButton) {
                        if (Shared.writeLockAfter(context, one)) after = one else model.notify("This couldn’t be saved. Free up some space, then try again.")
                    }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(one.words, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.weight(1f))
                    RadioButton(selected = one == after, onClick = null)
                }
            }
        }
    }
    if (asking) AlertDialog(
        onDismissRequest = { asking = false },
        title = { Text("Turn on App lock?") },
        text = { Text("HushOS won’t show in other apps’ file pickers.") },
        confirmButton = { TextButton(onClick = { asking = false; words = false; step = TurnOn.LOOK }) { Text("Turn on") } },
        dismissButton = { TextButton(onClick = { asking = false }) { Text("Cancel") } },
    )
    if (readable.isNotEmpty()) AlertDialog(
        onDismissRequest = { readable = emptyList() },
        title = { Text(if (readable.size == 1) "A file isn’t encrypted yet" else "Some files aren’t encrypted yet") },
        text = { Text("${named(readable.map { it.name })}. Free up some space and restart HushOS, or remove ${if (readable.size == 1) "it" else "them"} from this phone. ${if (readable.size == 1) "It stays" else "They stay"} in HushOS.") },
        confirmButton = { TextButton(onClick = { readable.forEach(model::forgetOffline); readable = emptyList() }) { Text("Remove from this phone") } },
        dismissButton = { TextButton(onClick = { readable = emptyList() }) { Text("Cancel") } },
    )
}

/* Names of files, the first few. */
private fun named(names: List<String>): String {
    val shown = names.take(3).joinToString(", ") { "“$it”" }
    return if (names.size > 3) "$shown and ${names.size - 3} more" else shown
}

/* Where turning it on is: whether the recovery phrase is to be checked first is looked up, then that, then the password. */
private enum class TurnOn { NOT, LOOK, WORDS, PROOF }

/* The password and, with two-step sign-in on, the second step: what a new sign-in would ask for. Then the phone's own check. */
@Composable
private fun ProveSignIn(model: DriveViewModel, onBack: () -> Unit, onAgain: () -> Unit, onDone: () -> Unit) {
    val alpine = Alpine.colors
    val holder = retain { StepUpHolder(model, StepPurpose.TWO_STEP, lasting = true) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    val flow = model.twoStepFlow
    val pending = flow.pending || holder.asking
    var password by retain { mutableStateOf("") }
    var tried by remember { mutableStateOf(false) }
    val on by AppLock.state.collectAsState()
    LaunchedEffect(Unit) { model.twoStepReset(); holder.prepare() }
    LaunchedEffect(on) { if (on != AppLock.State.OFF) onDone() }
    BackHandler { if (!pending) onBack() }
    AccountPage("Turn on App lock", onBack = if (pending) null else onBack) {
        FormBody {
            Text("If you turn off this phone’s screen lock, your password is the only way back in.", style = MaterialTheme.typography.bodyLarge)
            ConfirmPassword(password, { password = it }, tried, enabled = !pending)
            StepUpFields(holder, enabled = !pending)
            flow.error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
            Button(enabled = !pending, onClick = {
                tried = true
                if (password.isEmpty()) return@Button
                scope.withStep(holder, sheet) { twoStep -> model.turnOnAppLock(password, twoStep, stepGone = onAgain, renew = holder::renew, failed = holder::failed) }
            }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (flow.pending) "Turning on" else "Turn on") }
        }
    }
}
