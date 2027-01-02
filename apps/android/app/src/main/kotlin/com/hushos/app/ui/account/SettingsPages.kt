package com.hushos.app.ui.account

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.outlined.ArrowDropDown
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.hushos.app.data.account.Auth
import com.hushos.app.data.transfers.Background
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.NameField
import com.hushos.app.ui.Appearance
import com.hushos.app.ui.SecondButton
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.openWebPage
import com.hushos.app.ui.privacyUrl
import com.hushos.app.ui.rememberBackgroundAccess
import com.hushos.app.ui.termsUrl
import com.hushos.tokens.AlpineRadius
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.launch

/*
 * Settings' own pages (DESIGN.md, Settings): Profile, Sign-in and security, Notifications, Advanced and
 * About, and the pieces every one is made of. The first page and Plan and storage are in AccountScreen.kt.
 */

/* What the phone's own settings are called here, now that HushOS has a Settings of its own. */
internal const val OPEN_PHONE_SETTINGS = "Open phone settings"

/* Rows that belong together, as Android's own Settings draws them: one rounded card, a hair of ground between its rows. */
@Composable
internal fun SettingsGroup(title: String? = null, below: Dp = AlpineSpace.S4, rows: @Composable ColumnScope.() -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(AlpineRadius.Sheet)
    title?.let { Subheader(it) }
    Column(
        Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, bottom = below).fillMaxWidth().clip(shape)
            .then(if (alpine.high) Modifier.border(1.dp, alpine.edge, shape) else Modifier),
        verticalArrangement = Arrangement.spacedBy(2.dp), content = rows,
    )
}

/* One row's own ground in a group; `press` goes between, so its ripple keeps to the row. */
@Composable
internal fun Modifier.settingsRow(press: Modifier = Modifier): Modifier = clip(RoundedCornerShape(4.dp)).background(Alpine.colors.surface).then(press)
    .fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)

/*
 * A settings row: what it is, what it is now, and an arrow when it opens something. Where the two don't fit on one
 * line (a long email, a large text size) the value goes under the title, whole. `note`: a second line, for what can't
 * wait behind the row, such as a payment overdue.
 */
@Composable
internal fun SettingsRow(
    title: String, value: String? = null, icon: ImageVector? = null, note: String? = null, noteColour: Color = Alpine.colors.inkMuted, valueColour: Color = Alpine.colors.inkMuted, danger: Boolean = false,
    /* Opens a page of the website, not of the app. */
    web: Boolean = false,
    /* What the press does, for a screen reader, where the row's own words don't say it. */
    label: String? = null,
    leading: (@Composable () -> Unit)? = null, trailing: (@Composable () -> Unit)? = null, onClick: (() -> Unit)? = null,
) {
    val alpine = Alpine.colors
    Row(Modifier.settingsRow(if (onClick != null) Modifier.clickable(onClickLabel = label, onClick = onClick) else Modifier.semantics(mergeDescendants = true) {}), verticalAlignment = Alignment.CenterVertically) {
        if (icon != null) Icon(icon, null, tint = if (danger) alpine.danger else alpine.primary) else leading?.invoke()
        Column(Modifier.weight(1f).padding(start = if (icon != null || leading != null) AlpineSpace.S4 else 0.dp)) {
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(title, style = MaterialTheme.typography.bodyLarge, color = if (danger) alpine.danger else alpine.ink, modifier = Modifier.padding(end = AlpineSpace.S3))
                value?.let { Text(it, style = MaterialTheme.typography.bodyLarge, color = valueColour) }
            }
            note?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = noteColour) }
        }
        if (trailing != null) trailing()
        else if (onClick != null && !danger) Icon(if (web) Icons.AutoMirrored.Outlined.OpenInNew else Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S2))
    }
}

/* One of a few things chosen in a menu on the row: what it is, what is chosen, and a tick beside that. `busy`: a choice is being saved. */
@Composable
internal fun <T> SettingsChoice(title: String, choices: List<T>, chosen: T, says: (T) -> String, locked: Boolean, busy: Boolean, pick: (T) -> Unit) {
    val alpine = Alpine.colors
    var menu by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.settingsRow(Modifier.clickable(enabled = !locked, onClickLabel = "Change") { menu = true }), verticalAlignment = Alignment.CenterVertically) {
            FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(title, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.padding(end = AlpineSpace.S3))
                Text(says(chosen), style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
            }
            if (busy) CircularProgressIndicator(Modifier.padding(start = AlpineSpace.S2).size(16.dp).semantics { contentDescription = "Saving" }, strokeWidth = 2.dp)
            else Icon(Icons.Outlined.ArrowDropDown, null, tint = if (locked) alpine.inkMuted.copy(alpha = 0.4f) else alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S1))
        }
        Box(Modifier.align(Alignment.BottomEnd)) {
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                for (choice in choices) DropdownMenuItem(
                    text = { Text(says(choice)) }, modifier = Modifier.semantics { selected = choice == chosen },
                    trailingIcon = if (choice == chosen) ({ Icon(Icons.Outlined.Check, null, tint = alpine.primary) }) else null,
                    onClick = { menu = false; pick(choice) },
                )
            }
        }
    }
}

/* What a group's rows can't say themselves, under it. */
@Composable
internal fun SettingsNote(text: String, danger: Boolean = false) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = if (danger) Alpine.colors.danger else Alpine.colors.inkMuted,
        modifier = Modifier.padding(start = AlpineSpace.S8, end = AlpineSpace.S8, bottom = AlpineSpace.S4))
}

/* A page that couldn't be read, or read again: what is said of it, and the way to try. `trying`: it is being read now. */
@Composable
internal fun NotRead(words: String, trying: Boolean, colour: Color = Alpine.colors.ink, onTry: () -> Unit) =
    Column(Modifier.fillMaxWidth().padding(AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        Text(words, style = MaterialTheme.typography.bodyLarge, color = colour, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        SecondButton(enabled = !trying, onClick = onTry) { Text("Try again") }
    }

/* Who you are, to HushOS: the name, the email, the account ID support may ask for, and deleting the account, last. */
@Composable
internal fun ProfileScreen(model: DriveViewModel, state: DriveState, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    var editingName by rememberSaveable { mutableStateOf(false) }
    var deleting by rememberSaveable { mutableStateOf(false) }
    AccountPage("Profile", onBack) {
        SettingsGroup {
            SettingsRow("Name", state.user?.name?.ifEmpty { null } ?: "None") { editingName = true }
            state.user?.email?.ifEmpty { null }?.let { SettingsRow("Email", it) }
            state.user?.id?.let { id ->
                Row(Modifier.settingsRow(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Account ID", style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
                        Text(id, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), color = alpine.inkMuted,
                            maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    }
                    IconButton(onClick = {
                        (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Account ID", id))
                        model.notify("Account ID copied")
                    }) { Icon(Icons.Outlined.ContentCopy, "Copy account ID", tint = alpine.primary) }
                }
            }
        }
        SettingsGroup { SettingsRow("Delete account", danger = true) { deleting = true } }
    }
    if (editingName) {
        // Names stay in memory: saved state is written outside the app.
        var name by retain { mutableStateOf(state.user?.name.orEmpty()) }
        val save: () -> Unit = {
            editingName = false
            model.updateName(name.trim()) { failure -> model.notify(failure ?: "Name saved") }
        }
        AlertDialog(
            onDismissRequest = { editingName = false },
            title = { Text("Your name") },
            text = { NameField(name, { name = it }, null, canSave = name.isNotBlank(), onSave = save) },
            confirmButton = { TextButton(enabled = name.isNotBlank(), onClick = save) { Text("Save") } },
            dismissButton = { TextButton(onClick = { editingName = false }) { Text("Cancel") } },
        )
    }
    if (deleting) DeleteAccountDialog(model) { deleting = false }
}

@Composable
internal fun SecurityScreen(state: DriveState, onPassword: () -> Unit, onPhrase: () -> Unit, onTwoStep: () -> Unit, onAppLock: () -> Unit, onBack: () -> Unit) {
    val lock by com.hushos.app.data.account.AppLock.state.collectAsState()
    AccountPage("Sign-in and security", onBack) {
        SettingsGroup {
            SettingsRow("Password", "Change", onClick = onPassword)
            SettingsRow("Recovery phrase", "24 words", onClick = onPhrase)
            // Where this server offers it: nothing shows on one that has two-step off, or before it has answered.
            state.twoStep?.let { SettingsRow("Two-step sign-in", if (it.on) "On" else "Off", onClick = onTwoStep) }
            SettingsRow("App lock", if (lock == com.hushos.app.data.account.AppLock.State.OFF) "Off" else "On", onClick = onAppLock)
        }
    }
}

/* Light, Dark, or as this phone is. For this phone only: another device has its own. */
@Composable
internal fun AppearanceScreen(onBack: () -> Unit) {
    val alpine = Alpine.colors
    val activity = LocalActivity.current as? ComponentActivity ?: return
    // Shown as pressed at once; from Android 12 the system makes the screen again in the new colours.
    var chosen by remember { mutableStateOf(Appearance.of(activity)) }
    AccountPage("Appearance", onBack) {
        SettingsGroup {
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                for (one in Appearance.entries) Row(
                    Modifier.settingsRow(Modifier.selectable(selected = one == chosen, role = Role.RadioButton) { if (one != chosen) { chosen = one; Appearance.choose(activity, one) } }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(one.words, style = MaterialTheme.typography.bodyLarge, color = alpine.ink, modifier = Modifier.weight(1f).padding(end = AlpineSpace.S4))
                    // The row takes the tap; the button only shows the state.
                    RadioButton(selected = one == chosen, onClick = null)
                }
            }
        }
    }
}

/* The rare, heavy things: the keys, what the phone lets HushOS do while you're away, and the server. */
@Composable
internal fun AdvancedScreen(state: DriveState, onReplace: () -> Unit, onRotate: () -> Unit, onBackground: () -> Unit, onServer: () -> Unit, onBack: () -> Unit) {
    val context = LocalContext.current
    val access = rememberBackgroundAccess()
    AccountPage("Advanced", onBack) {
        SettingsGroup("Keys") {
            SettingsRow("Sharing keys", "Replace", note = state.resealing?.let { (done, total) -> "Sealing your shares again · $done of $total" }, onClick = onReplace)
            SettingsRow("Account key", "Rotate", onClick = onRotate)
        }
        SettingsGroup(if (Auth.isTablet(context)) "This tablet" else "This phone") {
            SettingsRow("HushOS in the Files app", "On")
            SettingsRow("Transfers in the background", if (access.battery && access.data) "On" else "Can be paused", onClick = onBackground)
        }
        SettingsGroup("Server") {
            // The server this phone signs in to; it opens read-only while signed in.
            SettingsRow("Address", state.origin.substringAfter("://").trimEnd('/'), onClick = onServer)
        }
    }
}

/*
 * What lets transfers carry on in the background, one line each; one that is off opens the phone's own settings for it.
 * Read again whenever HushOS comes back from them.
 */
@Composable
internal fun BackgroundScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val access = rememberBackgroundAccess()
    @Composable
    fun line(ok: Boolean, on: String, off: String, settings: () -> Intent) =
        if (ok) SettingsRow(on)
        else SettingsRow(off, note = OPEN_PHONE_SETTINGS, noteColour = Alpine.colors.primary) { runCatching { context.startActivity(settings()) } }
    AccountPage("Transfers in the background", onBack) {
        SettingsGroup {
            line(access.notifications, "Notifications on", "Notifications off") { Background.notificationSettings(context) }
            line(access.battery, "Battery optimisation off for HushOS", "Battery optimisation can pause transfers") { Background.batterySettings() }
            line(access.data, "Background data allowed", "Data Saver blocks background data") { Background.dataSettings(context) }
        }
    }
}

@Composable
internal fun AboutScreen(state: DriveState, onBack: () -> Unit) {
    val context = LocalContext.current
    AccountPage("About HushOS", onBack) {
        SettingsGroup {
            SettingsRow("Version", com.hushos.app.BuildConfig.VERSION_NAME)
            // The signed-in server's own pages (hushos.com's by default), as the stores require.
            SettingsRow("Privacy policy", web = true) { openWebPage(context, privacyUrl(state.origin)) }
            SettingsRow("Terms", web = true) { openWebPage(context, termsUrl(state.origin)) }
        }
    }
}

@Composable
internal fun DeleteAccountDialog(model: DriveViewModel, onDismiss: () -> Unit) {
    val alpine = Alpine.colors
    var password by retain { mutableStateOf("") }
    var typed by rememberSaveable { mutableStateOf("") }
    // Turned or folded while the server is asked, the dialog still waits for it, and shows what it says.
    var pending by retain { mutableStateOf(false) }
    var error by retain { mutableStateOf<String?>(null) }
    // The second step, for an account that has it on: asked for in the same dialog, before anything is deleted.
    val step = retain { StepUpHolder(model, com.hushos.app.data.account.StepPurpose.DELETE) }
    val sheet = rememberKeySheet()
    val scope = rememberCoroutineScope()
    // What was sent through links into the folders that go with the account and isn't added yet; refused for more of it, asked again.
    var again by retain { mutableStateOf<com.hushos.app.ui.sharing.AskedAgain?>(null) }
    val loss = com.hushos.app.ui.sharing.rememberLoss(Unit, again) { model.addLinks.lossOfAccount() }
    // Asked again, the links go off first: nobody who goes on sending can keep the account here.
    val endLinks = again != null && loss.known
    LaunchedEffect(Unit) { step.prepare() }
    AlertDialog(
        onDismissRequest = { if (!pending) onDismiss() },
        // A dialog is a window of its own: the page's secure flag does not reach it. Whenever the step here can be
        // answered with the recovery phrase, or with another device (whose code is shown here), the dialog itself
        // stays out of screenshots, recordings and recents.
        properties = androidx.compose.ui.window.DialogProperties(
            securePolicy = if (step.step.methods.any { it.secret }) androidx.compose.ui.window.SecureFlagPolicy.SecureOn
                else androidx.compose.ui.window.SecureFlagPolicy.Inherit,
        ),
        title = { Text("Delete account") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                Text("Every file, earlier version, share and link is deleted. This can’t be undone.")
                com.hushos.app.ui.sharing.LossLine(loss, families = true)
                PasswordField(password, { password = it; error = null }, "Password", error = error, enabled = !pending)
                OutlinedTextField(value = typed, onValueChange = { typed = it }, singleLine = true, label = { Text("Type DELETE to confirm") }, enabled = !pending, modifier = Modifier.fillMaxWidth())
                StepUpFields(step, enabled = !pending)
            }
        },
        confirmButton = {
            TextButton(enabled = !pending && !step.asking && password.isNotEmpty() && typed == "DELETE" && loss.loss != null, onClick = {
                scope.withStep(step, sheet) { twoStep ->
                    pending = true
                    val told = loss.told
                    model.deleteAccount(password, twoStep, told, endLinks) { failure ->
                        val refused = com.hushos.app.data.drive.FilesWaiting.of(failure)
                        val said = failure?.let { step.failed(it) }
                        if (refused == null) error = said else {
                            again = com.hushos.app.ui.sharing.AskedAgain(refused, told)
                            // Its plan is over by then, as the server's words say, and is read again.
                            error = refused.says.takeIf { refused.planStopped }
                            if (refused.planStopped) model.accountChanged()
                        }
                        pending = false
                    }
                }
            }) { Text(if (pending) "Deleting…" else if (endLinks) "Turn off links and delete" else "Delete forever", color = alpine.danger) }
        },
        dismissButton = { TextButton(enabled = !pending, onClick = onDismiss) { Text("Cancel") } },
    )
}
