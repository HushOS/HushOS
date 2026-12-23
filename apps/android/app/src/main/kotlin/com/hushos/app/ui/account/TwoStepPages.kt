package com.hushos.app.ui.account

import android.content.Context
import android.text.format.DateFormat
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import com.hushos.app.data.account.AppSetup
import com.hushos.app.data.account.RoundedHour
import com.hushos.app.data.account.SecurityEvent
import com.hushos.app.data.account.StepWords
import com.hushos.app.data.account.TwoStep
import com.hushos.app.data.account.TwoStepStatus
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.platform.Problems
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.WordBadge
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.tokens.AlpineSpace
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/*
 * Settings › Two-step sign-in (DESIGN.md, Settings), as the web has it. Off: the ways to turn it on, each with what it
 * takes. On: a row for each way with what it is now, and a page behind it where it is renamed, asked first, replaced and
 * removed; the backup codes and the recent activity are pages of their own. The pages that change something are in
 * TwoStepScreen.kt.
 */

/* `PASSKEY`: the one passkey, or the list of them. `ONE_KEY`: one of several, from that list. */
private enum class TwoStepPage { MAIN, PASSKEY, ONE_KEY, APP, OTHER_DEVICE, BACKUP, ACTIVITY, TURN_ON_APP, REPLACE_APP, ADD_APP, ADD_KEY, TURN_ON_DEVICE, REMOVE, NEW_CODES }

/* "13 Nov", and the minute as the emails carry it: "13 Nov, 14:08". */
internal fun twoStepDay(iso: String?): String? = iso?.let {
    runCatching { DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(Locale.UK, "dMMM"), Locale.UK).format(Instant.parse(it).atZone(ZoneId.systemDefault())) }.getOrNull()
}

private fun minute(context: Context, iso: String?): String? = iso?.let {
    runCatching {
        val at = Instant.parse(it).atZone(ZoneId.systemDefault())
        "${twoStepDay(iso)}, ${DateTimeFormatter.ofPattern(if (DateFormat.is24HourFormat(context)) "HH:mm" else "h:mm a").format(at)}"
    }.getOrNull()
}

private fun symbol(kind: String): ImageVector = when (kind) {
    TwoStepStatus.WEBAUTHN -> Icons.Outlined.Fingerprint
    TwoStepStatus.DEVICE -> Icons.Outlined.Devices
    else -> Icons.Outlined.Smartphone
}

@Composable
fun TwoStepScreen(model: DriveViewModel, state: DriveState, onBack: () -> Unit) {
    val alpine = Alpine.colors
    var page by rememberSaveable { mutableStateOf(TwoStepPage.MAIN) }
    /* The page a change was opened from: closing it goes back there. */
    var from by rememberSaveable { mutableStateOf(TwoStepPage.MAIN) }
    var status by remember { mutableStateOf<TwoStepStatus?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var events by remember { mutableStateOf<List<SecurityEvent>>(emptyList()) }
    var attempt by remember { mutableStateOf(0) }
    /* The passkey whose page is open, when there are several. */
    var keyId by rememberSaveable { mutableStateOf<String?>(null) }
    /*
     * The method a removal page was opened for, and whether it was the account's only one (then it is Turn off).
     * Retained, as the page's password is: a rotation or a fold keeps the page; a process put away does not.
     */
    var removing by retain { mutableStateOf<Pair<TwoStepStatus.Method, Boolean>?>(null) }
    /* Whether the passkey, or the device, being added is the account's first method: it turns the step on. Decided when its page opens. */
    var first by rememberSaveable { mutableStateOf(false) }
    /* Whether this phone holds the account's device key: it asks another device with it. Read with the settings. */
    var ownKey by remember { mutableStateOf(false) }
    var renaming by retain { mutableStateOf<TwoStepStatus.Method?>(null) }
    /* Changing which kind is asked first is under way. */
    var moving by remember { mutableStateOf(false) }
    /* Being read. */
    var reading by remember { mutableStateOf(true) }
    /* Changes that closed their page here. Together with `flow.reread`: every change that was made, or may have been. */
    var changes by remember { mutableIntStateOf(0) }
    /* Which of them `status` was read after. */
    var readAfter by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    val email = state.user?.email.orEmpty()
    // Whether this phone can use a passkey or security key for this server: only then can one be added.
    val passkeys = model.passkeys

    val flow = model.twoStepFlow
    // Read again after every change, and whenever a reply was lost: nothing else says what the account now is. Asking for
    // that is what puts the last answer out of sight (`Read`), so nobody who asks has to think of it.
    val asked = changes to flow.reread
    val stale = readAfter != asked
    LaunchedEffect(attempt, asked, flow.edits) {
        reading = true
        model.twoStep { TwoStep.status(it) }.fold(
            { next ->
                ownKey = model.ownsDeviceKey()
                status = next; problem = null; loaded = true; readAfter = asked; reading = false
                // The log is beside the settings, never instead of them: a failure there leaves it out.
                if (next != null) model.twoStep { TwoStep.securityEvents(it) }.getOrNull()?.let { events = it }
            },
            { failure -> reading = false; if (failure !is NotAuthenticated) problem = Problems.say(failure, "Two-step sign-in couldn’t be loaded.") },
        )
    }
    fun show(next: TwoStepPage) { page = next }
    fun open(next: TwoStepPage) { model.twoStepReset(); from = page; show(next) }
    fun leave() { model.twoStepReset(); page = from; removing = null; attempt++ }
    fun finish(said: String) { if (said.isNotEmpty()) model.notify(said); changes++; leave() }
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
    // A way's page goes when the way does, and one passkey's with it: to the list while others are left.
    LaunchedEffect(page, status) {
        val current = status ?: return@LaunchedEffect
        when (page) {
            TwoStepPage.ONE_KEY -> if (current.keys.none { it.id == keyId } || current.keys.size < 2) page = TwoStepPage.PASSKEY
            TwoStepPage.PASSKEY -> if (!current.has(TwoStepStatus.WEBAUTHN)) page = TwoStepPage.MAIN
            TwoStepPage.APP -> if (!current.has(TwoStepStatus.TOTP)) page = TwoStepPage.MAIN
            TwoStepPage.OTHER_DEVICE -> if (!current.has(TwoStepStatus.DEVICE)) page = TwoStepPage.MAIN
            TwoStepPage.BACKUP -> if (!current.on) page = TwoStepPage.MAIN
            else -> {}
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
            page = from
        }
        return
    }
    fun remove(method: TwoStepStatus.Method) { removing = method to (status?.last(method) == true); open(TwoStepPage.REMOVE) }
    fun askFirst(kind: String) {
        if (moving) return
        moving = true
        // Said in a notice, as on the iPhone: the page it was asked on may have been left, and no other one is about it.
        model.makeTwoStepDefault(kind) { failure ->
            moving = false
            if (failure == null) model.notify(TwoStepStatus.firstSaid(kind)) else model.notifyUntilRead(failure)
        }
    }
    /* Ask first, only while there is a choice. The one asked first can't be turned off, only another turned on. */
    @Composable
    fun AskFirst(kind: String) {
        val current = status ?: return
        if (current.choosing) SwitchRow("Ask first", current.asksFirst(kind), enabled = !moving && current.canAskFirst(kind)) { on -> if (on) askFirst(kind) }
    }
    @Composable
    fun Dates(method: TwoStepStatus.Method) {
        twoStepDay(method.createdAt)?.let { SettingsRow("Added", it) }
        twoStepDay(RoundedHour.latestText(method.lastUsedAt))?.let { SettingsRow("Last used", it) }
    }
    /* The last way is not removed: turning it off is turning two-step sign-in off, and it says so. */
    @Composable
    fun Remove(method: TwoStepStatus.Method, words: String) {
        SettingsGroup { SettingsRow(if (status?.last(method) == true) "Turn off two-step sign-in" else words, danger = true) { remove(method) } }
    }
    /* Another passkey: only where this phone can make one for this server; why not, where it can't. */
    @Composable
    fun Another(current: TwoStepStatus) {
        if (current.canAddKey(passkeys)) SettingsGroup { SettingsRow("Add another", label = "Add another passkey or security key") { first = false; open(TwoStepPage.ADD_KEY) } }
        else for (line in current.keyNotes(passkeys)) SettingsNote(line)
    }
    @Composable
    fun OnePasskey(key: TwoStepStatus.Method, alone: Boolean) {
        SettingsGroup {
            SettingsRow("Name", key.shownName) { renaming = key }
            Dates(key)
            if (key.synced) SettingsRow("Saved in a password manager")
            if (alone) AskFirst(TwoStepStatus.WEBAUTHN)
        }
        if (alone) status?.let { Another(it) }
        Remove(key, "Remove passkey")
    }

    when (page) {
        TwoStepPage.TURN_ON_APP -> { AuthenticatorScreen(model, AppSetup.ON, onBack = ::leave); return }
        TwoStepPage.REPLACE_APP -> { AuthenticatorScreen(model, AppSetup.REPLACE, onBack = ::leave); return }
        TwoStepPage.ADD_APP -> { AuthenticatorScreen(model, AppSetup.ADD, onBack = ::leave); return }
        TwoStepPage.ADD_KEY -> { KeyScreen(model, first = first, onBack = ::leave); return }
        TwoStepPage.TURN_ON_DEVICE -> { DeviceMethodScreen(model, first = first, status = status, onBack = ::leave); return }
        TwoStepPage.REMOVE -> removing?.let { (method, last) -> RemoveScreen(model, method, last, onBack = ::leave); return }
        TwoStepPage.NEW_CODES -> { NewCodesScreen(model, onBack = ::leave); return }
        else -> {}
    }
    val current = status
    val up = { show(if (page == TwoStepPage.ONE_KEY) TwoStepPage.PASSKEY else TwoStepPage.MAIN) }
    if (page != TwoStepPage.MAIN) BackHandler { up() }
    /* A page of what the account has: nothing of before a change, or that couldn't be read again, is offered as if it stood. */
    @Composable
    fun Read(content: @Composable (TwoStepStatus?) -> Unit) = when {
        problem != null -> NotRead(problem.orEmpty(), trying = reading, colour = alpine.danger) { attempt++ }
        !loaded || stale -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        else -> content(current)
    }
    when (page) {
        TwoStepPage.PASSKEY, TwoStepPage.ONE_KEY -> {
            val key = current?.keys?.let { keys -> if (page == TwoStepPage.ONE_KEY) keys.firstOrNull { it.id == keyId } else keys.singleOrNull() }
            AccountPage(if (key == null && current != null) "Passkeys" else TwoStepStatus.kindWords(TwoStepStatus.WEBAUTHN), up) {
                Read { now ->
                    if (key != null) OnePasskey(key, alone = page == TwoStepPage.PASSKEY)
                    else if (now != null) {
                        SettingsGroup { for (one in now.keys) SettingsRow(one.shownName, note = one.detail(::twoStepDay).ifEmpty { null }) { keyId = one.id; show(TwoStepPage.ONE_KEY) } }
                        if (now.choosing) SettingsGroup { AskFirst(TwoStepStatus.WEBAUTHN) }
                        Another(now)
                    }
                }
            }
        }
        TwoStepPage.APP -> AccountPage(TwoStepStatus.kindWords(TwoStepStatus.TOTP), up) {
            Read { now -> now?.app?.let { app ->
                SettingsGroup {
                    if (now.totpFrozen) SettingsRow("Paused", note = "A backup code or your recovery phrase lifts the pause.", noteColour = alpine.warning)
                    Dates(app)
                    AskFirst(TwoStepStatus.TOTP)
                }
                SettingsGroup { SettingsRow("Replace", label = "Replace authenticator app") { open(TwoStepPage.REPLACE_APP) } }
                Remove(app, "Remove authenticator app")
            } }
        }
        TwoStepPage.OTHER_DEVICE -> AccountPage(TwoStepStatus.kindWords(TwoStepStatus.DEVICE), up) {
            Read { now -> now?.device?.let { device ->
                SettingsGroup {
                    Dates(device)
                    AskFirst(TwoStepStatus.DEVICE)
                }
                Remove(device, "Turn off")
            } }
        }
        TwoStepPage.BACKUP -> AccountPage("Backup codes", up) {
            Read { now -> if (now != null) SettingsGroup {
                SettingsRow("Backup codes", now.codesLeft, valueColour = if (now.codesLow) alpine.warning else alpine.inkMuted)
                SettingsRow("New codes") { open(TwoStepPage.NEW_CODES) }
            } }
        }
        TwoStepPage.ACTIVITY -> AccountPage("Recent activity", up) {
            val context = LocalContext.current
            SettingsGroup { for (event in events) SettingsRow(event.words, note = listOfNotNull(event.device, minute(context, event.createdAt)).joinToString(" · ").ifEmpty { null }) }
        }
        else -> AccountPage("Two-step sign-in", onBack, badge = "On".takeIf { current?.on == true && !stale && problem == null }) {
            Read { now ->
                if (now != null) {
                    if (now.on) Ways(now, passkeys, ownKey, onPage = ::show) { next -> first = false; open(next) }
                    else Choices(now, passkeys, ownKey) { next -> first = true; open(next) }
                    if (events.isNotEmpty()) SettingsGroup { SettingsRow("Recent activity") { show(TwoStepPage.ACTIVITY) } }
                }
            }
        }
    }

    renaming?.let { key -> RenameKeyDialog(model, key) { renaming = null } }
}

/* Off: the ways to turn it on. One that can't be used from here stays, and says why. */
@Composable
private fun Choices(status: TwoStepStatus, passkeys: Boolean, ownKey: Boolean, onOpen: (TwoStepPage) -> Unit) {
    Text(StepWords.TURN_ON_INTRO, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S4))
    SettingsGroup {
        WayRow(
            symbol(TwoStepStatus.WEBAUTHN), TwoStepStatus.kindWords(TwoStepStatus.WEBAUTHN), if (passkeys) TwoStepStatus.needs(TwoStepStatus.WEBAUTHN) else StepWords.KEYS_IN_BROWSER,
            badge = "Easiest".takeIf { passkeys }, onClick = if (passkeys) { { onOpen(TwoStepPage.ADD_KEY) } } else null,
        )
        WayRow(symbol(TwoStepStatus.TOTP), TwoStepStatus.kindWords(TwoStepStatus.TOTP), TwoStepStatus.needs(TwoStepStatus.TOTP)) { onOpen(TwoStepPage.TURN_ON_APP) }
        if (status.showsDevice) WayRow(
            symbol(TwoStepStatus.DEVICE), TwoStepStatus.kindWords(TwoStepStatus.DEVICE), status.deviceNote ?: TwoStepStatus.needs(TwoStepStatus.DEVICE),
            onClick = if (status.canTurnOnDevice(ownKey)) { { onOpen(TwoStepPage.TURN_ON_DEVICE) } } else null,
        )
    }
}

/* On: each way and what it is now. A way the account hasn't got opens its setup (`onOpen`), one it has its page (`onPage`). */
@Composable
private fun Ways(status: TwoStepStatus, passkeys: Boolean, ownKey: Boolean, onPage: (TwoStepPage) -> Unit, onOpen: (TwoStepPage) -> Unit) {
    val alpine = Alpine.colors
    @Composable
    fun Way(kind: String, title: String = TwoStepStatus.kindWords(kind), onClick: () -> Unit) =
        SettingsRow(title, status.value(kind), valueColour = if (status.value(kind) == "Paused") alpine.warning else alpine.inkMuted, onClick = onClick)
    SettingsGroup {
        when {
            status.keys.isNotEmpty() -> Way(TwoStepStatus.WEBAUTHN, if (status.keys.size > 1) "Passkeys" else TwoStepStatus.kindWords(TwoStepStatus.WEBAUTHN)) { onPage(TwoStepPage.PASSKEY) }
            status.canAddKey(passkeys) -> Way(TwoStepStatus.WEBAUTHN) { onOpen(TwoStepPage.ADD_KEY) }
            else -> SettingsRow(TwoStepStatus.kindWords(TwoStepStatus.WEBAUTHN), status.value(TwoStepStatus.WEBAUTHN), note = StepWords.KEYS_IN_BROWSER)
        }
        Way(TwoStepStatus.TOTP) { if (status.app != null) onPage(TwoStepPage.APP) else onOpen(TwoStepPage.ADD_APP) }
        if (status.showsDevice) when {
            status.device != null -> Way(TwoStepStatus.DEVICE) { onPage(TwoStepPage.OTHER_DEVICE) }
            status.canTurnOnDevice(ownKey) -> Way(TwoStepStatus.DEVICE) { onOpen(TwoStepPage.TURN_ON_DEVICE) }
            else -> SettingsRow(TwoStepStatus.kindWords(TwoStepStatus.DEVICE), status.value(TwoStepStatus.DEVICE).takeIf { status.deviceNote == null }, note = status.deviceNote)
        }
        SettingsRow("Backup codes", status.codesLeft, valueColour = if (status.codesLow) alpine.warning else alpine.inkMuted) { onPage(TwoStepPage.BACKUP) }
    }
}

/* A way to confirm it's you: its sign, its name, what it takes, and an arrow while it can be chosen (`onClick`). */
@Composable
internal fun WayRow(icon: ImageVector, title: String, note: String, badge: String? = null, onClick: (() -> Unit)?) {
    val alpine = Alpine.colors
    Row(Modifier.settingsRow(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier.semantics(mergeDescendants = true) {}), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = if (onClick != null) alpine.primary else alpine.inkMuted)
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2), itemVerticalAlignment = Alignment.CenterVertically) {
                Text(title, style = MaterialTheme.typography.bodyLarge, color = if (onClick != null) alpine.ink else alpine.inkMuted)
                badge?.let { WordBadge(it) }
            }
            Text(note, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
        if (onClick != null) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
    }
}
