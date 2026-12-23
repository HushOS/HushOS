package com.hushos.app.ui.account

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.service.chooser.ChooserResult
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hushos.app.data.account.PhraseAskWords
import com.hushos.app.data.account.PhraseCheck
import com.hushos.app.data.drive.Shared
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.SecureWindow
import com.hushos.app.ui.SensitiveClipboard
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

/* Which words an app took the kit of, and the session they are recorded as saved under. Never the words: they go when the app leaves the screen. */
private class KitTaken(val session: Shared.Session, val version: Long)

/*
 * The new account's recovery kit, before the drive (the web's /setup/recovery-key): the words read back from the
 * account, and two ways to keep them. Save the kit goes through the share sheet, and once an app was picked there
 * Continue goes in. I’ll write them down asks for three words back first, since nothing here can see paper. Copy is in
 * the menu, and counts as neither: a clipboard isn't a place to keep them. `signingUp`: it is sign-up's last step.
 *
 * The words are behind the phone's check (PhraseCheck), but for the ones made a moment ago. Continue isn't: it shows
 * nothing, and the app a kit went to has just covered this one, so coming back would ask only to let someone go on.
 */
@Composable
fun FirstKitScreen(model: DriveViewModel, signingUp: Boolean, onDone: () -> Unit) {
    val state by model.state.collectAsStateWithLifecycle()
    // Another account signed in through a file picker: nothing asked, taken or picked for the last one stands for it.
    key(state.user?.id) { FirstKit(model, signingUp, onDone) }
}

@Composable
private fun FirstKit(model: DriveViewModel, signingUp: Boolean, onDone: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val check = retain { model.phraseCheck(fresh = true) }
    val state = check.state.collectAsStateWithLifecycle().value
    val current = (state as? PhraseCheck.State.Shown)?.words
    /* The kit the share sheet was last opened with, and the one an app took. */
    var offered by retain { mutableStateOf<KitTaken?>(null) }
    var taken by retain { mutableStateOf<KitTaken?>(null) }
    // The words being picked back out of the kit: they stay while the app is away, so the kit can be looked at elsewhere.
    var checking by retain { mutableStateOf<DriveViewModel.RecoveryKit?>(null) }
    var entering by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    // A kit replaced since (on the web) is not that one.
    val saved = taken?.takeIf { current == null || it.version == current.version }
    SecureWindow()
    BackHandler { checking = null }
    PhraseGate(check, inFront = checking == null && saved == null)
    KitFileWithPage(context)
    val picked = kitTaken(context) { taken = offered }

    /* The kit is somewhere: recorded as saved, then in. */
    fun enter(session: Shared.Session, version: Long) {
        if (entering) return
        entering = true; problem = null
        scope.launch {
            when (model.confirmRecovery(session, version)) {
                true -> { model.notify("Recovery phrase saved"); onDone() }
                false -> {
                    val said = "Couldn’t record that. Check your connection and try again."
                    if (checking != null) model.notify(said) else problem = said
                }
                // The session ended: sign-in is on screen now, and the words come first after it.
                null -> {}
            }
            entering = false
        }
    }
    fun save(kit: DriveViewModel.RecoveryKit) {
        offered = kit.session?.let { KitTaken(it, kit.version) }
        shareKit(context, model.state.value.user, kit, picked)
    }

    checking?.let { kept ->
        CheckWordsScreen(kept.phrase, onBack = { checking = null }) { kept.session?.let { enter(it, kept.version) } }
        return
    }
    Column(Modifier.fillMaxSize().background(alpine.ground).safeDrawingPadding()) {
        DestinationBar("") {
            if (current != null) Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "Other ways") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    DropdownMenuItem(text = { Text("Copy words") }, leadingIcon = { Icon(Icons.Outlined.ContentCopy, null) }, onClick = {
                        menu = false
                        SensitiveClipboard.copy(context, "Recovery phrase", current.phrase)
                        model.notify("Copied. Paste it somewhere private, then clear your clipboard.")
                    })
                    if (saved != null) DropdownMenuItem(text = { Text("Save the kit again") }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = { menu = false; save(current) })
                }
            }
        }
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S8),
            verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4),
        ) {
            SignupHeader(if (signingUp) 4 else null, "Save your recovery kit",
                AnnotatedString("These 24 words get you back in if you forget your password. HushOS can’t recover them for you."))
            // The words were put away by leaving, after a kit was taken: asking for them again is offered, not made.
            val away = saved != null && state is PhraseCheck.State.Closed
            if (current != null) PhraseWords(current.phrase, columns = 3) else if (!away) PhraseAsk(check, state)
            problem?.let { Box(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) { FlowNote(it) } }
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                val wide = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                if (saved != null) {
                    val label = if (entering) "Opening HushOS…" else "Continue"
                    // One filled button a screen: the password's own, while it is asked for.
                    if (current != null || away) Button(enabled = !entering, onClick = { enter(saved.session, saved.version) }, modifier = wide) { Text(label) }
                    else OutlinedButton(enabled = !entering, onClick = { enter(saved.session, saved.version) }, modifier = wide) { Text(label) }
                } else if (current != null) Button(enabled = !entering, onClick = { save(current) }, modifier = wide) { Text("Save the kit") }
                if (away) OutlinedButton(enabled = !entering, onClick = check::ask, modifier = wide) { Text(PhraseAskWords.SHOW) }
                if (current != null) OutlinedButton(enabled = !entering, onClick = { checking = current }, modifier = wide) { Text("I’ll write them down") }
            }
            if (current != null) Text("Save it or write it down, and keep it somewhere safe.", style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
        }
    }
}

/*
 * Tells when another app was picked in the share sheet opened with what this returns, for a kit and for the backup codes.
 * Android says only which one was picked, never what it did.
 */
@Composable
internal fun kitTaken(context: Context, took: () -> Unit): android.content.IntentSender {
    DisposableEffect(context) {
        val receiver = KitPicked.receiver(took)
        ContextCompat.registerReceiver(context, receiver, IntentFilter(KitPicked.action(context)), ContextCompat.RECEIVER_NOT_EXPORTED)
        onDispose { context.unregisterReceiver(receiver) }
    }
    return remember(context) { KitPicked.sender(context) }
}

/*
 * What the share sheet says about a kit, or the backup codes. The chooser doesn't offer HushOS (shareChooser), and should it still be the
 * app picked, the kit is inside the account it is meant to open: not kept. Nor is it when no app is named, which is how
 * newer Androids report the sheet's own Copy.
 */
internal object KitPicked {
    fun action(context: Context) = "${context.packageName}.KIT_TAKEN"

    /* Mutable, or the system could not write in it which app was picked; only this app can receive it. */
    fun sender(context: Context): android.content.IntentSender =
        PendingIntent.getBroadcast(context, 0, Intent(action(context)).setPackage(context.packageName), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE).intentSender

    fun receiver(took: () -> Unit) = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val app = app(intent)
            if (app != null && app != context.packageName) took()
        }
    }

    private fun app(intent: Intent): String? {
        val said = if (Build.VERSION.SDK_INT >= 35) IntentCompat.getParcelableExtra(intent, Intent.EXTRA_CHOOSER_RESULT, ChooserResult::class.java)?.selectedComponent else null
        return (said ?: IntentCompat.getParcelableExtra(intent, Intent.EXTRA_CHOSEN_COMPONENT, ComponentName::class.java))?.packageName
    }
}
