package com.hushos.app.ui

import com.hushos.app.data.drive.RemovalShown
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.WideNavigationRail
import androidx.compose.material3.WideNavigationRailDefaults
import androidx.compose.material3.WideNavigationRailItem
import androidx.compose.material3.WideNavigationRailItemDefaults
import androidx.compose.material3.WideNavigationRailValue
import androidx.compose.material3.rememberWideNavigationRailState
import androidx.compose.material3.adaptive.ExperimentalMaterial3AdaptiveApi
import androidx.compose.material3.adaptive.currentWindowAdaptiveInfo
import androidx.compose.material3.adaptive.layout.AnimatedPane
import androidx.compose.material3.adaptive.layout.PaneAdaptedValue
import androidx.compose.material3.adaptive.layout.SupportingPaneScaffold
import androidx.compose.material3.adaptive.layout.SupportingPaneScaffoldRole
import androidx.compose.material3.adaptive.layout.ThreePaneScaffoldValue
import androidx.compose.material3.adaptive.layout.calculatePaneScaffoldDirective
import androidx.compose.material3.adaptive.navigation.BackNavigationBehavior
import androidx.compose.material3.adaptive.navigation.ThreePaneScaffoldPredictiveBackHandler
import androidx.compose.material3.adaptive.navigation.rememberSupportingPaneScaffoldNavigator
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteScaffoldLayout
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteType
import androidx.compose.runtime.remember
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.ui.draw.clip
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material3.HorizontalDivider
import androidx.compose.foundation.layout.fillMaxHeight
import com.hushos.app.data.drive.parts
import com.hushos.app.data.account.PlanDisplay
import com.hushos.app.ui.account.AccountDeletedScreen
import com.hushos.app.ui.account.SettingsScreen
import com.hushos.app.ui.account.ApprovalSheet
import com.hushos.app.ui.account.AskForNotifications
import com.hushos.app.ui.account.FirstKitScreen
import com.hushos.app.ui.account.FreshWordsScreen
import com.hushos.app.ui.account.PhraseScreen
import com.hushos.app.ui.account.RecoverScreen
import com.hushos.app.ui.account.SignInScreen
import com.hushos.app.ui.account.SignupFlow
import com.hushos.app.ui.account.SignupScreen
import com.hushos.app.ui.drive.FilesScreen
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.Gate
import com.hushos.app.ui.drive.HomeScreen
import com.hushos.app.ui.drive.InfoPane
import com.hushos.app.ui.drive.InfoSheet
import com.hushos.app.ui.drive.ItemActions
import com.hushos.app.ui.drive.ItemSheet
import com.hushos.app.ui.drive.Notice
import com.hushos.app.ui.drive.mayChangeNow
import com.hushos.app.ui.drive.whyUnchangeable
import com.hushos.app.ui.drive.TransferItem
import com.hushos.app.ui.drive.formatSpace
import com.hushos.app.ui.families.InvitationSheet
import com.hushos.app.ui.families.MemberCheckSheet
import com.hushos.app.ui.families.outOfReach
import com.hushos.app.ui.sharing.MarkContactStep
import com.hushos.app.ui.sharing.OwnWordsSheet
import com.hushos.app.ui.photos.PhotosScreen
import com.hushos.app.ui.sharing.SharedScreen
import com.hushos.app.ui.viewers.ArchiveScreen
import com.hushos.app.ui.viewers.EditorMarks
import com.hushos.app.ui.viewers.MarkdownViewer
import com.hushos.app.ui.viewers.TextEditorScreen
import com.hushos.tokens.AlpineSpace
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.background
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Group
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Photo
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.NavigationBarItemDefaults
import kotlinx.coroutines.launch
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material3.AlertDialog
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.IconButton
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material.icons.outlined.CloudDownload
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Surface
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel

/* The gate, then Home, Files, Shared and Account as bottom tabs. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun HushOSApp(model: DriveViewModel = viewModel()) {
    val state by model.state.collectAsStateWithLifecycle()
    // Locked: nothing else is composed, so every sheet, dialog and menu goes with it. What was open is there again after the unlock.
    val lock by com.hushos.app.data.account.AppLock.state.collectAsStateWithLifecycle()
    val loading: @Composable () -> Unit = { Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() } }
    val cover: (@Composable () -> Unit)? = if (model.byPassword) {
        // A second step on its way would sign in all the same, and turn the lock off.
        BackHandler(model.recovery == null && model.signup == null && model.heldWords == null) { if (!model.stepBusy) model.backToLock() }
        // The drive is still held for an editor: not a glimpse of it behind sign-in.
        if (state.gate == Gate.SIGNED_IN || state.gate == Gate.CHECKING) ({ Noticed(model, state) { FormColumn { SignInScreen(model, state) } } }) else null
    } else when (behindLock(lock, state.gate)) {
        BehindLock.ASK -> ({ com.hushos.app.ui.account.LockScreen(model) })
        BehindLock.WAIT -> loading
        BehindLock.PASS -> null
    }
    KeptPlaces(state.gate, model.placesOf, cover) { Opened(model, state) }
}

/*
 * Where the screens were (the tab, a typed search) is kept while `cover` stands in their place, for the account they are of
 * (`owner`): it goes as that one ends, or another comes.
 */
@Composable
internal fun KeptPlaces(gate: Gate, owner: String, cover: (@Composable () -> Unit)?, content: @Composable () -> Unit) {
    val screens = androidx.compose.runtime.saveable.rememberSaveableStateHolder()
    val place = if (gate == Gate.SIGNED_IN) owner else ""
    var kept by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(place, gate) {
        if (kept.isNotEmpty() && (gate == Gate.SIGNED_OUT || place.isNotEmpty() && place != kept)) { screens.removeState(kept); kept = "" }
        // And the sign-in that led to it: the address typed there isn't for whoever signs in next.
        if (place.isNotEmpty()) { kept = place; screens.removeState("") }
    }
    if (cover != null) cover() else screens.SaveableStateProvider(place) { content() }
}

internal enum class BehindLock { ASK, WAIT, PASS }

/* The lock screen asks while there is a session to open: signed out for certain, no check opens anything, and sign-in comes. Until that is known, neither. */
internal fun behindLock(lock: com.hushos.app.data.account.AppLock.State, gate: Gate): BehindLock = when (lock) {
    com.hushos.app.data.account.AppLock.State.OFF, com.hushos.app.data.account.AppLock.State.OPEN -> BehindLock.PASS
    com.hushos.app.data.account.AppLock.State.UNKNOWN -> BehindLock.ASK
    else -> when (gate) { Gate.SIGNED_OUT -> BehindLock.PASS; Gate.CHECKING -> BehindLock.WAIT; else -> BehindLock.ASK }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Opened(model: DriveViewModel, state: DriveState) {
    // New recovery words held in memory (a rotation's before its sign-in, or a reset's whose sign-in didn't happen):
    // in place of everything, the tabs included, so no tap leaves them. Nothing else on this phone can show them again.
    model.heldWords?.let { held ->
        Noticed(model, state) { FormColumn { FreshWordsScreen(model, held) { model.heldWordsSaved() } } }
        return
    }
    // They were checked, and the sign-in that waited for them is out: nothing of the session that is over is drawn meanwhile.
    if (model.signingInAfterWords) { Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() }; return }
    // Account recovery, signed in or out: its own screens until the new phrase, which is saved signed in.
    model.recovery?.let { flow ->
        if (flow.step != DriveViewModel.RecoveryStep.NEW_PHRASE) { Noticed(model, state) { FormColumn { RecoverScreen(model, state) } }; return }
        if (state.gate == Gate.SIGNED_IN) {
            // Back leads nowhere from words still to be saved, as after a rotation; it must not close the app over them.
            BackHandler {}
            Noticed(model, state) { FormColumn { PhraseScreen(model, fresh = true) { model.leaveRecovery() } } }
            return
        }
    }
    // Sign-up, signed out until the account exists; then its recovery kit, with no way into Drive but keeping it.
    model.signup?.let { flow ->
        if (flow.step != SignupFlow.Step.Kit) { Noticed(model, state) { SignupScreen(model, state) }; return }
        if (state.gate == Gate.SIGNED_IN) {
            Noticed(model, state) { FirstKitScreen(model, signingUp = true) { model.leaveSignup(); model.openRequest("home") } }
            return
        }
    }
    // Words this phone made (a sign-up or a recovery) that the app was stopped before they were checked: shown again first.
    val waitingFor by com.hushos.app.data.account.RecoveryWords.waitingFor.collectAsStateWithLifecycle()
    val signedInAs = state.user?.id?.takeIf { state.gate == Gate.SIGNED_IN }
    if (signedInAs != null && waitingFor?.equals(signedInAs, ignoreCase = true) == true) { Noticed(model, state) { WordsWaiting(model) }; return }
    when (state.gate) {
        Gate.CHECKING -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() }
        // Behind the lock screen, which is up; this is its "Use your password".
        Gate.LOCKED -> Noticed(model, state) { FormColumn { SignInScreen(model, state) } }
        Gate.SIGNED_OUT -> Noticed(model, state) { FormColumn { if (state.accountDeleted) AccountDeletedScreen(onDone = model::clearSignedOut) else SignInScreen(model, state) } }
        Gate.SIGNED_IN -> {
            // This version is no longer served (AppUpdate): asked again whenever the app comes to the front, and nothing else is.
            val changes by com.hushos.app.data.platform.AppUpdate.changes.collectAsStateWithLifecycle()
            val origin = model.currentVault?.api?.session?.origin
            val owed = remember(changes, origin) { origin != null && com.hushos.app.data.platform.AppUpdate.owed(origin) }
            // While the app is on screen the lists follow the server, as the web's feed does; in the background nothing polls.
            val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
            LaunchedEffect(lifecycle, owed) {
                lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.RESUMED) {
                    if (owed) { model.askAboutUpdate(); return@repeatOnLifecycle }
                    // What came through links is taken in only while the app is on screen.
                    model.addLinks.takingIn.inFront = true
                    com.hushos.app.data.TransferQueue.onScreen = true
                    try {
                        // Back in front: kept folders (shared ones too) are looked at now, not at the next tick.
                        model.onForeground()
                        while (true) { kotlinx.coroutines.delay(10_000); model.liveSync() }
                    } finally {
                        model.addLinks.takingIn.inFront = false
                        com.hushos.app.data.TransferQueue.onScreen = false
                    }
                }
            }
            // Its screen takes the tabs' place once nothing is open over them: an editor, or a sheet, dialog or menu (each a
            // window of its own, which has the focus). Known from an earlier start, it comes first.
            var updating by rememberSaveable(origin) { mutableStateOf(owed) }
            // Not kept waiting by the refusal's own alert, which has the focus too.
            val focused = androidx.compose.ui.platform.LocalWindowInfo.current.isWindowFocused
            val refused = state.error == com.hushos.app.data.platform.Problems.OUTDATED
            var front by remember { mutableStateOf(focused) }
            LaunchedEffect(focused, refused) { if (!refused) front = focused }
            val alone = front && state.editing == null && state.editingImage == null
            LaunchedEffect(owed, alone) {
                if (!owed) updating = false else if (alone) updating = true
            }
            // Said by the screen, and not by an alert too. The alert stays while there is no screen: it has the way to the update.
            LaunchedEffect(updating, refused) { if (updating && refused) model.clearError() }
            if (updating) Noticed(model, state) { UpdateScreen(model, state) } else Main(model, state)
        }
    }
    // A session that ended on its own gets its own words, not "Something went wrong".
    // Removed from the account on another device: said as that, not as a password change.
    if (state.signedOutNotice && state.gate == Gate.SIGNED_OUT) AlertDialog(
        onDismissRequest = model::clearSignedOut,
        title = { Text(if (state.removed) "Removed from your account" else "You’ve been signed out") },
        text = {
            Text(
                if (state.removed) "This ${if (com.hushos.app.data.account.Auth.isTablet(LocalContext.current)) "tablet" else "phone"} was removed from your account. Sign in again."
                else "You were signed out. Sign in to carry on.",
            )
        },
        confirmButton = { TextButton(onClick = model::clearSignedOut) { Text("Sign in") } },
    )
    state.archive?.let { item -> model.archiveBrowse?.takeIf { it.id == item.id }?.let { browse -> ArchiveScreen(model, browse, close = model::closeArchive) } }
    state.viewing?.let { viewing -> com.hushos.app.ui.viewers.ImageViewer(model, state, viewing, close = model::closeViewer) }
    state.reading?.let { reading ->
        val context = LocalContext.current
        // Open with leaves the viewer first: with no app for the type, the notice offering Send a copy is drawn
        // on the screen beneath, which the viewer would otherwise cover.
        MarkdownViewer(reading, close = model::closeReading, openElsewhere = {
            openElsewhere(context, reading.uri, reading.file, model)
            model.closeReading()
        }, unreadable = { missing -> model.unreadable(context, reading, missing) },
            edit = com.hushos.app.ui.drive.editsReading(model, state, reading)?.let { { com.hushos.app.ui.drive.editsReading(model, model.state.value, reading)?.let { row -> model.startEditing(row) } } },
            updateOwed = model.updateOwed) {
            // As the image viewer says it of the file on screen, under the bar. The way to check its writer is the app's to show, beneath this.
            reading.marked?.let { (item, version) ->
                val mark = com.hushos.app.ui.sharing.versionMarks(model, state, item)
                    .of(version, first = com.hushos.app.ui.sharing.VersionMark.Checking) ?: return@let
                Box(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S2)) {
                    com.hushos.app.ui.sharing.VersionMarkLabel(model, item, mark, again = model::checkReading, checking = model::closeReading)
                }
            }
        }
    }
    state.olderAsk?.let { copy ->
        AlertDialog(
            onDismissRequest = model::closeOlderAsk,
            title = { Text("Open “${copy.name}”?") },
            text = { Text(if (model.updateOwed) OLDER_KEPT else OLDER_COPY) },
            confirmButton = { TextButton(onClick = { model.openOlder(copy) }) { Text("Open") } },
            dismissButton = { TextButton(onClick = model::closeOlderAsk) { Text("Cancel") } },
        )
    }
    // The editors after the viewers: a rebuilt activity shows its dialogs in this order, and an editor is opened over a viewer.
    state.editing?.let { id -> model.textEdit?.takeIf { it.item.id == id }?.let { edit ->
        val may = mayChangeNow(model, state, edit.target)
        val why = if (may == false) whyUnchangeable(model, state, edit.target) else null
        val unsure = !model.families.savesNow(edit.target)
        val said = unsureSaid(model, edit.target, unsure)
        LaunchedEffect(may, why, edit.target, unsure, said) { edit.mayChange(may, why, unsure, said) }
        TextEditorScreen(edit, close = model::closeEditor, checkAgain = { model.families.checkAgain(edit.target) }, marks = { row -> EditorMarks(model, state, row, edit.contentUnknown) })
    } }
    state.editingImage?.let { id -> model.imageEdit?.takeIf { it.item.id == id }?.let { edit ->
        val may = mayChangeNow(model, state, edit.target)
        val why = if (may == false) whyUnchangeable(model, state, edit.target) else null
        val unsure = !model.families.savesNow(edit.target)
        val said = unsureSaid(model, edit.target, unsure)
        LaunchedEffect(may, why, edit.target, unsure, said) { edit.mayChange(may, why, unsure, said) }
        com.hushos.app.ui.viewers.ImageEditorScreen(edit, close = model::closeImageEditor, checkAgain = { model.families.checkAgain(edit.target) }, marks = { row -> EditorMarks(model, state, row, edit.markUnknown) })
    } }
    // After the viewers too: asked from one, it lies above it on a phone turned meanwhile.
    if (state.gate == Gate.SIGNED_IN) com.hushos.app.ui.sharing.RunQuestion(model)
    // What happened and what to do, in plain words. The exception's own text went to the log (DriveViewModel.io).
    state.error?.let { problem ->
        AlertDialog(
            onDismissRequest = model::clearError,
            confirmButton = {
                when (problem.way) {
                    null -> TextButton(onClick = model::clearError) { Text("OK") }
                    com.hushos.app.data.platform.Problem.Way.UPDATE -> TextButton(onClick = { model.clearError(); model.openStore() }) { Text("Update") }
                }
            },
            dismissButton = if (problem.way == null) null else ({ TextButton(onClick = model::clearError) { Text("Not now") } }),
            title = { Text(problem.title) },
            text = { Text(problem.body) },
        )
    }
}

/*
 * A screen drawn instead of Main (sign-in, sign-up, recovery, a kit waiting to be checked), with Main's notices at its
 * foot: a failed word check, or a link that can't be used here, says so on these screens too.
 */
@Composable
private fun Noticed(model: DriveViewModel, state: DriveState, content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize()) {
        content()
        state.notice?.let { notice ->
            NoticeBar(notice, model, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().imePadding().widthIn(max = SnackbarMax).padding(12.dp))
        }
    }
}

/* Signed out and in recovery, a form's column: phone-width fields and buttons, centred on a wide window. */
@Composable
private fun FormColumn(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().readableWidth(Frame.Form)) { content() }
}

/*
 * A new account's or a recovery's words, left unchecked when the app was stopped: the server decides. Checked already
 * (on the web, say) lets Drive open; waiting, or no answer, keeps the words and their check up, as the web's setup page does.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun WordsWaiting(model: DriveViewModel) {
    var unsaved by remember { mutableStateOf<Boolean?>(null) }
    var asked by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        unsaved = model.recoveryWordsUnsaved()
        asked = true
        if (unsaved == false) com.hushos.app.data.account.RecoveryWords.settled()
    }
    if (!asked || unsaved == false) { Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() }; return }
    FirstKitScreen(model, signingUp = false) { com.hushos.app.data.account.RecoveryWords.settled() }
}

private enum class Tab(val label: String) {
    HOME("Home"), FILES("Files"), PHOTOS("Photos"), SHARED("Shared"), SETTINGS("Settings");

    companion object {
        /* Where the server has Photos switched on it has a tab, and Settings is behind the person's picture on Home. */
        fun shown(photos: Boolean) = entries.filter { it != if (photos) SETTINGS else PHOTOS }
    }
}

@OptIn(ExperimentalMaterial3AdaptiveApi::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Main(model: DriveViewModel, state: DriveState) {
    val alpine = Alpine.colors
    var tab by rememberSaveable { mutableStateOf(Tab.HOME) }
    // Which page of Home is up ("home", "search", "phone", "folder:<id>"), kept here so a notice can open one.
    var home by rememberSaveable { mutableStateOf("home") }
    var transfersOpen by rememberSaveable { mutableStateOf(false) }
    // Not enough room for an upload: the three ways out, from the transfers sheet's Make room.
    var makingRoom by rememberSaveable { mutableStateOf(false) }
    val scope = androidx.compose.runtime.rememberCoroutineScope()
    // Notifications, asked once per account once this screen settles, never while a sheet or dialog has the focus.
    AskForNotifications(state.user?.id, androidx.compose.ui.platform.LocalWindowInfo.current.isWindowFocused)
    val tabs = Tab.shown(photos = model.photos.on)
    /* Settings: its tab, or its page on Home where Photos has that. */
    fun showSettings() { if (Tab.SETTINGS in tabs) tab = Tab.SETTINGS else { home = "settings"; tab = Tab.HOME } }
    // Photos was switched on or off meanwhile: Settings moves, and what was open goes with it.
    LaunchedEffect(tabs) {
        if (tab !in tabs) { if (tab == Tab.SETTINGS) showSettings() else tab = Tab.HOME }
        if (Tab.SETTINGS in tabs && home == "settings") home = "home"
    }
    LaunchedEffect(state.request) {
        val request = state.request ?: return@LaunchedEffect
        when {
            request == "phone" -> { tab = Tab.HOME; home = "phone"; model.clearRequest() }
            request == "home" -> { tab = Tab.HOME; home = "home"; model.clearRequest() }
            // Launcher shortcuts: Search, or the folder last added to with the + menu's action (BrowseScreen runs it).
            request == "search" -> { tab = Tab.HOME; home = "search"; model.clearRequest() }
            request == "shortcut" -> scope.launch {
                model.clearRequest()
                val folder = model.lastFolder()
                tab = Tab.FILES
                model.openRequest("files:${folder.orEmpty()}:")
            }
            // The transfer notification's tap.
            request == "transfers" -> { transfersOpen = true; model.clearRequest() }
            // These are taken (and cleared) by the screen they open: the link browser, a folder, By me, Trash.
            request.startsWith("link:") || request.startsWith("shared:") -> tab = Tab.SHARED
            // A folder or a file, waited for there while it is looked for, or the family's folders (an invitation joined).
            request.startsWith("files:") || request.startsWith("node:") || request.startsWith("family:") -> tab = Tab.FILES
            request == "trash" || request == "words" || request.startsWith("letin:") || request.startsWith("familypage:") || request == "devices" || request == "photo-backup" -> showSettings()
            // A tapped families or two-step notice: Settings, where the families and sign-in settings are.
            request == "families" || request == "account" -> { showSettings(); model.clearRequest() }
            else -> model.clearRequest()
        }
    }
    // A sheet is its own window above this screen: it draws the notice too, so feedback is never hidden under it.
    // The bars at the foot, measured, so the + button and the lists' ends rise over them.
    var footBars by remember { mutableStateOf(0.dp) }
    val density = androidx.compose.ui.platform.LocalDensity.current
    // The window, its size class and posture: the bar, the rail or the wide rail; Info beside the list or as a sheet.
    val adaptive = currentWindowAdaptiveInfo(supportLargeAndXLargeWidth = true)
    val (widthDp, heightDp) = windowDp()
    val directive = calculatePaneScaffoldDirective(adaptive)
    val beside = directive.maxHorizontalPartitions > 1
    // Info is a destination of its own: the item's id, kept by the navigator across a fold, an unfold or a resize.
    val info = rememberSupportingPaneScaffoldNavigator<String>(scaffoldDirective = directive)
    val infoId = info.currentDestination?.takeIf { it.pane == SupportingPaneScaffoldRole.Supporting }?.contentKey
    // The tab Info was opened in (another tab closes it) and the sheet it led to (Share, Tags), kept the same way.
    var infoTab by rememberSaveable { mutableStateOf(tab) }
    var infoSheet by rememberSaveable { mutableStateOf<ItemSheet?>(null) }
    val tabletop = adaptive.windowPosture.isTabletop
    val nav = navKind(widthDp, heightDp, tabletop, infoBeside = beside && infoId != null)
    val frame = AppFrame(nav, beside, tabletopSheetMax(heightDp, horizontalHingeBottomDp(adaptive, density.density), tabletop))
    fun closeInfo() = scope.launch {
        infoSheet = null
        while (info.currentDestination?.pane == SupportingPaneScaffoldRole.Supporting && info.canNavigateBack(BackNavigationBehavior.PopLatest)) {
            info.navigateBack(BackNavigationBehavior.PopLatest)
        }
    }
    val infoHost = remember(info) {
        object : InfoHost {
            override fun open(item: com.hushos.app.data.vault.Opened) {
                scope.launch {
                    // One Info at a time: another item replaces it, so Back closes Info rather than stepping through items.
                    if (info.currentDestination?.pane == SupportingPaneScaffoldRole.Supporting) info.navigateBack(BackNavigationBehavior.PopLatest)
                    infoTab = tab
                    info.navigateTo(SupportingPaneScaffoldRole.Supporting, item.id)
                }
            }
        }
    }
    LaunchedEffect(tab) { if (infoId != null && infoTab != tab) closeInfo() }
    // Read again on every change the lists redraw for (state is new after each sync, trash or unshare). A removal the
    // server confirmed closes Info; rows dropped to be read again (a rotation, a catalogue update) keep the last one shown.
    val infoItem = infoId?.takeIf { infoTab == tab }?.let { id ->
        // Not state: it only matters to a later pass, and is set after this one is applied.
        val last = remember(id) { java.util.concurrent.atomic.AtomicReference<com.hushos.app.data.vault.Opened?>(null) }
        // Once shown, the node Info means is that workspace's: a share's node by the same id as one of this
        // account's own is another node, and neither one's removal or return speaks for the other.
        val workspace = last.get()?.node?.workspaceId
        val live = model.liveItem(id, workspace)
        if (live != null) androidx.compose.runtime.SideEffect { last.set(live) }
        // On the first pass nothing has been shown yet: the live row's own workspace answers for it, so a share
        // already taken back closes Info at once rather than after some unrelated redraw.
        val checked = workspace ?: live?.node?.workspaceId
        // A received share's item after its own parent's list was refreshed: still named there, or gone from it.
        val shown = live ?: last.get()
        val parent = shown?.node?.parentId
        // Evidence of a refresh counts only for the parent the item is in now: moved elsewhere, the new folder's
        // list says nothing until a refresh of it, begun after the move, has finished.
        val parentRefresh = remember(id) { ParentRefresh() }
        val parentLoading = parent != null && parent in state.loading
        val refreshed = shown != null && parentRefresh.observe(shown.node.workspaceId, parent, id, parentLoading)
        val lookup = infoLookup(
            live = live != null, held = model.holds(id, workspace), removed = checked?.let { model.removed(it, id) } == true,
            outOfReach = checked?.let { model.outOfReach(it) } == true, seen = last.get() != null,
            missingFromList = shown != null && missingFromShareList(shown, model.ownWorkspace(), refreshed, parent?.let { state.folders[it] }),
        )
        when (lookup) {
            InfoLookup.SHOW -> live
            InfoLookup.HOLD -> last.get()
            InfoLookup.CLOSE -> { LaunchedEffect(id) { closeInfo() }; null }
            InfoLookup.FIND -> {
                // `find` opens the row's folder, so once found the row is held and the next pass shows it live.
                val found by androidx.compose.runtime.produceState<com.hushos.app.data.vault.Opened?>(null, id) { value = model.find(id) ?: run { closeInfo(); null } }
                found?.takeIf { model.liveItem(it.id, it.node.workspaceId) != null }
            }
        }
    }
    val searching = tab == Tab.HOME && home == "search"
    // Search takes the whole screen on a phone, as Material's search view does; a rail stays beside it.
    val suiteType = when {
        nav == NavKind.BAR && searching -> NavigationSuiteType.None
        nav == NavKind.BAR -> NavigationSuiteType.NavigationBar
        else -> NavigationSuiteType.WideNavigationRailCollapsed
    }
    val railState = rememberWideNavigationRailState(if (nav == NavKind.WIDE_RAIL) WideNavigationRailValue.Expanded else WideNavigationRailValue.Collapsed)
    LaunchedEffect(nav) { if (nav == NavKind.WIDE_RAIL) railState.expand() else railState.collapse() }
    val select = { entry: Tab -> if (tab == entry && entry == Tab.HOME) home = "home"; tab = entry }
    CompositionLocalProvider(
        LocalNotice provides { state.notice?.let { NoticeBar(it, model, Modifier.padding(12.dp)) } },
        LocalFootBars provides footBars,
        LocalFrame provides frame,
        LocalInfoShown provides infoItem?.takeIf { beside }?.let { it.node.workspaceId to it.id },
    ) {
    NavigationSuiteScaffoldLayout(
        navigationSuiteType = suiteType,
        navigationSuite = {
            when (suiteType) {
                NavigationSuiteType.NavigationBar -> TabBar(tabs, tab, select)
                NavigationSuiteType.WideNavigationRailCollapsed -> TabRail(tabs, tab, railState, select)
                else -> {}
            }
        },
    ) {
    Scaffold(
        containerColor = alpine.ground,
        // The bar pays the navigation bar's inset; beside a rail the content pays it here, once, for every screen.
        contentWindowInsets = WindowInsets.navigationBars.only(WindowInsetsSides.Bottom),
        modifier = Modifier.consumeWindowInsets(
            when (suiteType) {
                NavigationSuiteType.NavigationBar -> WindowInsets.navigationBars.only(WindowInsetsSides.Bottom)
                NavigationSuiteType.WideNavigationRailCollapsed -> WideNavigationRailDefaults.windowInsets.only(WindowInsetsSides.Start)
                else -> WindowInsets(0)
            },
        ),
        snackbarHost = {
            // At the foot, just above the tabs; the + button rises over them (LocalFootBars). On Files they
            // sit over the paste bar, which belongs to the folder. A snackbar's width on a wide window.
            val lift = if (tab == Tab.FILES && state.clipboard != null) 80.dp else 0.dp
            Column(Modifier.widthIn(max = SnackbarMax).padding(bottom = lift).onSizeChanged { footBars = with(density) { it.height.toDp() } }) {
                state.notice?.let { notice ->
                    NoticeBar(notice, model, Modifier.padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = if (state.transfers.isEmpty() && state.queued.isEmpty()) 4.dp else 0.dp))
                }
                val all = state.queued + state.transfers
                if (all.isNotEmpty()) TransferBar(all, offline = state.unreachable) { transfersOpen = true }
            }
        },
    ) { padding ->
        // One layout for every window, so a fold or an unfold finds each screen's saved state where it left it:
        // the list, and Info beside it only while there is room for two panes.
        val value = if (beside && infoItem != null) ThreePaneScaffoldValue(PaneAdaptedValue.Expanded, PaneAdaptedValue.Expanded, PaneAdaptedValue.Hidden)
            else ThreePaneScaffoldValue(PaneAdaptedValue.Expanded, PaneAdaptedValue.Hidden, PaneAdaptedValue.Hidden)
        SupportingPaneScaffold(
            directive = directive,
            value = value,
            modifier = Modifier.padding(bottom = padding.calculateBottomPadding()),
            mainPane = {
                AnimatedPane {
                    CompositionLocalProvider(LocalInfo provides infoHost) {
                        // Photos take the whole width: more of them, not larger ones.
                        Box(if (tab == Tab.PHOTOS) Modifier.fillMaxSize() else Modifier.fillMaxSize().readableWidth()) {
                            when (tab) {
                                Tab.HOME -> HomeScreen(model, state, home, go = { home = it })
                                Tab.FILES -> FilesScreen(model, state)
                                Tab.PHOTOS -> PhotosScreen(model, state)
                                Tab.SHARED -> SharedScreen(model, state)
                                Tab.SETTINGS -> SettingsScreen(model, state)
                            }
                        }
                    }
                }
            },
            supportingPane = {
                AnimatedPane(Modifier.preferredWidth(Frame.Info)) {
                    infoItem?.let { item ->
                        InfoPane(model, state, item, onShare = { infoSheet = ItemSheet.SHARE }, onTags = { infoSheet = ItemSheet.TAGS }, onClose = { closeInfo(); model.refreshAccess() })
                    }
                }
            },
        )
    }
    }
    // Back closes Info first, beside the list; as a sheet, the sheet takes Back itself.
    ThreePaneScaffoldPredictiveBackHandler(info, BackNavigationBehavior.PopLatest)
    // Info as a sheet on a window without room beside the list (and the sheets Info leads to, either way).
    infoItem?.let { item ->
        CompositionLocalProvider(LocalInfo provides null) {
            val sheet = infoSheet
            // On a phone, closing Share or Tags closes Info too, as it always has; beside the list, Info stays.
            if (sheet != null) ItemActions(model, state, item, open = sheet) { infoSheet = null; if (!beside) closeInfo(); model.refreshAccess() }
            else if (!beside) InfoSheet(model, state, item, onShare = { infoSheet = ItemSheet.SHARE }, onTags = { infoSheet = ItemSheet.TAGS }, dismiss = { closeInfo(); model.refreshAccess() })
        }
    }
    if (transfersOpen) TransferSheet(model, state.queued + state.transfers, state.unreachable, makeRoom = { transfersOpen = false; makingRoom = true }) { transfersOpen = false }
    if (makingRoom) StorageFullSheet(model, state, (state.queued + state.transfers).filter { it.noRoom }) { makingRoom = false }
    // Its window must lie above People's when asked from there: after a re-creation (a rotation) it is made a frame
    // late, so it comes after the People sheet's again instead of beneath it.
    var settled by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { settled = true }
    if (settled && model.showingOwnWords) OwnWordsSheet(model, state, model::closeOwnWords)
    if (settled) MarkContactStep(model)
    // The family sheets outlive what started them: the invitation (from a link) and a member's check (from a row).
    model.families.invitation?.let { token -> InvitationSheet(model, state, token) { model.families.invitation = null } }
    model.families.checking?.let { check -> MemberCheckSheet(model, check) { model.families.checking = null } }
    // Answering another device's request, from Home's banner or Devices' row.
    model.approvals.answering?.let { answer -> ApprovalSheet(model.approvals, answer) }
    BackgroundSheet(active = state.queued.any { !it.done })
    }
}

/* A snackbar's widest, as Material draws them on a large window; a phone's is its width. */
private val SnackbarMax = 600.dp

/* The icon for a tab, filled while it is the one open. */
private fun tabIcon(entry: Tab, on: Boolean) = when (entry) {
    Tab.HOME -> if (on) Icons.Filled.Home else Icons.Outlined.Home
    Tab.FILES -> if (on) Icons.Filled.Folder else Icons.Outlined.Folder
    Tab.PHOTOS -> if (on) Icons.Filled.Photo else Icons.Outlined.Photo
    Tab.SHARED -> if (on) Icons.Filled.Group else Icons.Outlined.Group
    Tab.SETTINGS -> if (on) Icons.Filled.Settings else Icons.Outlined.Settings
}

/* The bottom bar, on phones and any window too short or too narrow for a rail. */
@Composable
private fun TabBar(tabs: List<Tab>, tab: Tab, select: (Tab) -> Unit) {
    val alpine = Alpine.colors
    Column {
        // High contrast has no shadows or tonal steps, so a rule marks where the list ends.
        if (alpine.high) androidx.compose.material3.HorizontalDivider(color = alpine.divider)
        NavigationBar(containerColor = alpine.surface) {
            for (entry in tabs) {
                val on = tab == entry
                NavigationBarItem(
                    selected = on,
                    onClick = { select(entry) },
                    // Selected is a filled icon in the tint pill with an ink label, never the tint alone.
                    icon = { Icon(tabIcon(entry, on), contentDescription = null) },
                    // One line always: at a narrow width and the largest font a label broke mid-word ("Share d").
                    label = { Text(entry.label, maxLines = 1, softWrap = false, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis) },
                    colors = NavigationBarItemDefaults.colors(
                        selectedIconColor = alpine.onTint, indicatorColor = alpine.tint, selectedTextColor = alpine.ink,
                        unselectedIconColor = alpine.inkMuted, unselectedTextColor = alpine.inkMuted,
                    ),
                )
            }
        }
    }
}

/*
 * The rail, on the ground like the web's sidebar, with the same tabs in the same order and the bar's
 * selected look. Icons over labels while collapsed; labels beside them once there is room.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun TabRail(tabs: List<Tab>, tab: Tab, state: androidx.compose.material3.WideNavigationRailState, select: (Tab) -> Unit) {
    val alpine = Alpine.colors
    val expanded = state.targetValue == WideNavigationRailValue.Expanded
    Row {
        WideNavigationRail(state = state, colors = WideNavigationRailDefaults.colors(containerColor = alpine.ground, contentColor = alpine.ink)) {
            for (entry in tabs) {
                val on = tab == entry
                WideNavigationRailItem(
                    selected = on,
                    onClick = { select(entry) },
                    icon = { Icon(tabIcon(entry, on), contentDescription = null) },
                    label = { Text(entry.label, maxLines = 1, softWrap = false, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis) },
                    railExpanded = expanded,
                    colors = WideNavigationRailItemDefaults.colors(
                        selectedIconColor = alpine.onTint, selectedTextColorTopIconPosition = alpine.ink, selectedTextColorStartIconPosition = alpine.ink,
                        selectedIndicatorColor = alpine.tint, unselectedIconColor = alpine.inkMuted, unselectedTextColor = alpine.inkMuted,
                    ),
                )
            }
        }
        // High contrast has no tonal steps: a rule marks where the rail ends, as one marks the bar's edge.
        if (alpine.high) androidx.compose.material3.VerticalDivider(color = alpine.divider)
    }
}

/*
 * Android 13 and later ask before an app shows notifications. The first time
 * something is queued in the background, HushOS says why it wants to (the
 * transfer notification) before the system asks; "Not now" isn't asked again.
 */
@Composable
fun rememberBackgroundAccess(): com.hushos.app.data.transfers.BackgroundAccess {
    val context = androidx.compose.ui.platform.LocalContext.current
    var access by remember { mutableStateOf(com.hushos.app.data.transfers.Background.read(context)) }
    // Read again whenever HushOS comes back, from Settings or anywhere else.
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    androidx.compose.runtime.DisposableEffect(lifecycle) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_RESUME) access = com.hushos.app.data.transfers.Background.read(context)
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    return access
}

/*
 * Asked when a transfer or a keep starts in the background queue, never at launch, and
 * only when something would stop it there: notifications off, battery optimisation on,
 * or Data Saver blocking HushOS. Each says what it does in a line and has its own button;
 * "Not now" is remembered for a week.
 */
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun BackgroundSheet(active: Boolean) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember { context.getSharedPreferences("asked", android.content.Context.MODE_PRIVATE) }
    val access = rememberBackgroundAccess()
    var showing by remember { mutableStateOf(false) }
    LaunchedEffect(active) {
        val notNow = prefs.getLong("background-not-now", 0L).takeIf { it > 0L }
        if (active && com.hushos.app.data.transfers.Background.shouldAsk(com.hushos.app.data.transfers.Background.read(context), notNow, System.currentTimeMillis())) showing = true
    }
    // Everything turned on in the phone's settings meanwhile: nothing left to ask.
    LaunchedEffect(access) { if (access.allSet) showing = false }
    if (!showing) return
    val notNow = { showing = false; prefs.edit().putLong("background-not-now", System.currentTimeMillis()).apply() }
    Sheet(onDismissRequest = notNow) { BackgroundAsk(access, notNow) }
}

/* The prompt's body: what is off, a line and a button each, and Not now. Save to HushOS asks with it too. */
@Composable
fun BackgroundAsk(access: com.hushos.app.data.transfers.BackgroundAccess, notNow: () -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember { context.getSharedPreferences("asked", android.content.Context.MODE_PRIVATE) }
    val ask = androidx.activity.compose.rememberLauncherForActivityResult(androidx.activity.result.contract.ActivityResultContracts.RequestPermission()) {}
    val open = { intent: android.content.Intent -> runCatching { context.startActivity(intent) } }
    Column(Modifier.padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
        Text("Let HushOS finish transfers in the background", style = MaterialTheme.typography.titleLarge)
        if (!access.notifications) BackgroundRow(null, "Allow notifications") {
            // The system prompt once; after that, only the phone's settings can turn it on.
            if (com.hushos.app.data.transfers.Background.asksForNotifications && !prefs.getBoolean("notifications", false)) {
                prefs.edit().putBoolean("notifications", true).apply(); ask.launch(android.Manifest.permission.POST_NOTIFICATIONS)
            } else open(com.hushos.app.data.transfers.Background.notificationSettings(context))
        }
        if (!access.battery) BackgroundRow("In the list, turn battery optimisation off for HushOS.", com.hushos.app.ui.account.OPEN_PHONE_SETTINGS) {
            open(com.hushos.app.data.transfers.Background.batterySettings())
        }
        if (!access.data) BackgroundRow("Data Saver blocks transfers in the background.", com.hushos.app.ui.account.OPEN_PHONE_SETTINGS) {
            open(com.hushos.app.data.transfers.Background.dataSettings(context))
        }
        TextButton(onClick = notNow, modifier = Modifier.align(Alignment.End)) { Text("Not now") }
    }
}

@Composable
private fun BackgroundRow(text: String?, action: String, onClick: () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        text?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted) }
        SecondButton(onClick = onClick) { Text(action) }
    }
}

/* A notice: its words, and the one thing to do about it (Undo, Show, Open). */
@Composable
fun NoticeBar(notice: Notice, model: DriveViewModel, modifier: Modifier = Modifier) {
    val alpine = Alpine.colors
    Snackbar(
        modifier = modifier,
        shape = MaterialTheme.shapes.extraSmall,
        containerColor = alpine.snackbar, contentColor = alpine.onSnackbar,
        action = notice.undo?.let { undo -> { TextButton(onClick = { model.dismissNotice(notice.id); undo() }, colors = androidx.compose.material3.ButtonDefaults.textButtonColors(contentColor = alpine.snackbarAction)) { Text(notice.action) } } },
    ) {
        // Taller than half the screen (the largest text), it scrolls, so its button stays in reach.
        if (notice.whole) Text(notice.text, Modifier.heightIn(max = (androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp / 2).dp).verticalScroll(rememberScrollState()))
        else Text(notice.text, maxLines = 3)
    }
}

/* Between two asks for room, or two runs of them, with nothing of it sent. */
private val TransferItem.roomIsMade get() = makingRoom && (waiting || fraction <= 0f)

/* What kind of transfer a row is, in the board's terms: up, down, or kept on this phone. */
private fun direction(item: TransferItem) = when (item.kind) { "keep" -> "keep"; "download" -> "down"; else -> "up" }

private fun plural(n: Int, one: String, many: String = "${one}s") = "$n ${if (n == 1) one else many}"

/* The one headline the bar, the sheet and the notification share. */
fun transferHeadline(list: List<TransferItem>, offline: Boolean): String {
    val running = list.filter { !it.done }
    if (running.isNotEmpty()) {
        if (offline && running.all { it.waiting }) return "Waiting for a connection"
        if (running.all { it.roomIsMade }) return com.hushos.app.data.transfers.MakingRoom.WORDS
        val dirs = running.map(::direction).toSet()
        // A kept folder is one job for everything in it, named as itself.
        if (running.size == 1 && running[0].folder) return "Keeping “${running[0].name}” on this phone"
        val n = when {
            running.all { it.folder } -> plural(running.size, "folder")
            running.any { it.folder } -> plural(running.size, "item")
            else -> plural(running.size, "file")
        }
        return when {
            dirs.size > 1 -> "Transferring $n"
            "up" in dirs -> "Uploading $n"
            "down" in dirs -> "Downloading $n"
            else -> "Keeping $n on this phone"
        }
    }
    val failed = list.count { it.failed }
    if (failed > 0) return "${plural(failed, "transfer")} didn’t finish"
    val done = list.filter { it.done }
    if (done.isNotEmpty() && done.all { direction(it) == "up" }) return "${plural(done.size, "file")} uploaded"
    return if (done.isEmpty()) "No transfers" else "${plural(done.size, "transfer")} finished"
}

/* A failure's reason, in words that say what to do. */
fun transferReason(item: TransferItem): String =
    // A paste's own words may name its file, which says nothing of room.
    if (item.unpasted != null && !item.noRoom && com.hushos.app.data.TransferQueue.isNoRoom(item.message)) item.message.orEmpty()
    else if (item.noRoom && item.unpasted?.item?.isFolder == true) "Not enough room for this folder."
    else com.hushos.app.data.TransferQueue.reasonWords(item.message)

/* A row's own line: waiting, how far, or how it ended. */
private fun statusLine(item: TransferItem, offline: Boolean): String = when {
    item.failed -> transferReason(item)
    item.done -> when (direction(item)) { "keep" -> "On this phone"; "down" -> "Downloaded"; else -> "Uploaded" }
    // A family upload waiting out a key change in its folder (FamilyUploads), as iOS and the web say it.
    // (queued again, or paused in its run between looks with nothing sent yet).
    item.keyChange && !offline && (item.waiting || item.fraction <= 0f) -> com.hushos.app.data.families.FamilyUploads.FINISHING
    item.roomIsMade && !offline -> com.hushos.app.data.transfers.MakingRoom.WORDS
    item.waiting -> if (offline) "Waiting for a connection" else "Waiting"
    // A kept folder: how many of its files are done, the bar measuring bytes.
    item.files != null -> "${item.files.first} of ${item.files.second} files" + if (item.fraction > 0f) " · ${(item.fraction * 100).toInt()}%" else ""
    item.fraction <= 0f -> "Preparing"
    else -> "${(item.fraction * 100).toInt()}%"
}

/*
 * Transfers, collapsed: a card above the navigation bar with the shared headline
 * and how many are done; a tap opens the sheet with every file. It steps aside
 * while the add menu is open.
 */
@Composable
private fun TransferBar(transfers: List<TransferItem>, offline: Boolean, onOpen: () -> Unit) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(com.hushos.tokens.AlpineRadius.Card)
    val running = transfers.filter { !it.done }
    Row(
        Modifier.fillMaxWidth().padding(12.dp).raised(shape).background(alpine.card, shape).clip(shape).clickable(onClick = onOpen).heightIn(min = 64.dp).padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        when {
            running.isNotEmpty() && !(offline && running.all { it.waiting }) ->
                CircularProgressIndicator(progress = { transfers.map { if (it.done) 1f else it.fraction }.average().toFloat() }, modifier = Modifier.size(24.dp), strokeWidth = 3.dp)
            running.isNotEmpty() -> Icon(Icons.Outlined.CloudOff, null, tint = alpine.inkMuted)
            transfers.any { it.failed } -> Icon(Icons.Outlined.WarningAmber, null, tint = alpine.danger)
            else -> Icon(Icons.Outlined.CheckCircle, null, tint = alpine.success)
        }
        Column(Modifier.weight(1f).padding(horizontal = 16.dp)) {
            Text(transferHeadline(transfers, offline), style = MaterialTheme.typography.bodyLarge, fontWeight = androidx.compose.ui.text.font.FontWeight.Medium)
            Text("${transfers.count { it.done && !it.failed }} of ${transfers.size}", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
        Icon(Icons.Outlined.ExpandLess, "Open transfers", tint = alpine.inkMuted)
    }
}

/*
 * The transfers sheet: one row per file with its own bar and line; Cancel asks
 * first (the web's words), a failure says what to do and offers Retry or Remove
 * from list, and the foot has Retry failed, Clear finished and Cancel all.
 */
@Composable
fun TransferSheet(model: DriveViewModel, transfers: List<TransferItem>, offline: Boolean, makeRoom: () -> Unit, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    var cancelling by remember { mutableStateOf<List<TransferItem>?>(null) }
    var menu by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(transfers.isEmpty()) { if (transfers.isEmpty()) dismiss() }
    val failed = transfers.filter { it.failed }
    val retryable = failed.filter { !it.noRoom && it.retry != null }
    // Every failure is "not enough room": retrying can't help, so the one way on is Make room, at the foot.
    val onlyRoom = failed.isNotEmpty() && failed.all { it.noRoom }
    val running = transfers.filter { !it.done && it.cancel != null }
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().fillMaxHeight().padding(bottom = 16.dp)) {
            Text(transferHeadline(transfers, offline), style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp))
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                for (item in transfers.sortedByDescending { it.failed }) {
                    Row(Modifier.fillMaxWidth().heightIn(min = 72.dp).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(36.dp).background(alpine.fill, RoundedCornerShape(10.dp)), contentAlignment = Alignment.Center) {
                            Icon(
                                when (direction(item)) { "keep", "down" -> Icons.Outlined.CloudDownload; else -> Icons.Outlined.CloudUpload },
                                null, tint = if (item.failed) alpine.danger else alpine.primary, modifier = Modifier.size(20.dp),
                            )
                        }
                        Column(Modifier.weight(1f).padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            // Cut in the middle, so the start and the extension both show.
                            Text(item.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.MiddleEllipsis)
                            if (!item.done && !item.waiting) Meter(item.fraction)
                            Text(statusLine(item, offline), style = MaterialTheme.typography.bodyMedium, maxLines = if (item.failed) Int.MAX_VALUE else 2,
                                color = when { item.failed -> alpine.danger; item.done -> alpine.success; else -> alpine.inkMuted })
                        }
                        when {
                            !item.done && item.cancel != null -> IconButton(onClick = { cancelling = listOf(item) }) { Icon(Icons.Outlined.Close, "Cancel ${item.name}") }
                            item.failed -> Row(verticalAlignment = Alignment.CenterVertically) {
                                // Out of room: Make room on the row only when other failures need Retry; otherwise it is the foot's.
                                if (item.noRoom) { if (!onlyRoom) TextButton(onClick = makeRoom) { Text("Make room") } }
                                else item.retry?.let { retry -> TextButton(onClick = retry) { Text("Retry") } }
                                Box {
                                    IconButton(onClick = { menu = item.id }) { Icon(Icons.Outlined.MoreVert, "More for ${item.name}") }
                                    DropdownMenu(expanded = menu == item.id, onDismissRequest = { menu = null }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                                        DropdownMenuItem(text = { Text("Remove from list") }, onClick = { menu = null; item.dismiss?.invoke() })
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // The sheet's actions sit at its foot, not under the last row; with none to offer, no foot.
            val finished = transfers.any { it.done && !it.failed }
            if (onlyRoom || retryable.size >= 2 || finished || running.size > 1) HorizontalDivider(color = alpine.divider)
            if (onlyRoom || retryable.size >= 2 || finished || running.size > 1) Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (onlyRoom) Button(onClick = makeRoom) { Text("Make room") }
                // One failed row already has its own Retry; the foot offers Retry failed from two (as iOS).
                else if (retryable.size >= 2) SecondButton(onClick = { model.goAgain(retryable) }) { Text("Retry failed") }
                if (finished) TextButton(onClick = model::clearFinished) { Text("Clear finished") }
                Spacer(Modifier.weight(1f))
                if (running.size > 1) TextButton(onClick = { cancelling = running }) { Text("Cancel all", color = alpine.danger) }
            }
        }
    }
    cancelling?.let { list ->
        AlertDialog(
            onDismissRequest = { cancelling = null },
            title = { Text(if (list.size == 1) "Cancel this transfer?" else "Cancel ${list.size} transfers?") },
            text = { Text("What is still on its way stops and isn’t kept.") },
            confirmButton = { TextButton(onClick = { list.forEach { it.cancel?.invoke() }; cancelling = null }) { Text(if (list.size == 1) "Cancel it" else "Cancel them all", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { cancelling = null }) { Text("Keep going") } },
        )
    }
}

/*
 * Not enough room, when an upload doesn't fit: empty the trash or remove earlier versions,
 * here, then the refused uploads go again. No way to the web's plans (store payment rules).
 */
@Composable
private fun StorageFullSheet(model: DriveViewModel, state: DriveState, waiting: List<TransferItem>, dismiss: () -> Unit) =
    Sheet(onDismissRequest = dismiss) { StorageFull(model, state, waiting, dismiss) }

/* What is in it. Neither way deletes anything before its question was answered. */
@Composable
internal fun StorageFull(model: DriveViewModel, state: DriveState, waiting: List<TransferItem>, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val context = androidx.compose.ui.platform.LocalContext.current
    val busy = if (state.removingVersions) "versions" else if (state.trashes[com.hushos.app.ui.drive.TrashPlace.Mine]?.emptying != null) "trash" else null
    // As it was shown when it was tapped: the question's words, and what goes.
    var removing by androidx.compose.runtime.retain.retain { mutableStateOf<RemovalShown?>(null) }
    var emptying by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) { model.refreshStorage(); model.refreshAccount() }
    // Space freed: what didn't fit goes again, and nothing waits here any more.
    LaunchedEffect(waiting.isEmpty()) { if (waiting.isEmpty()) dismiss() }
    // Then they made room already: only the Trash is left to empty, and gives back what it takes without its own.
    val makeRoom = state.allowance?.versionsMakeRoom == true
    val trash = state.storage?.let { it.parts(0L, makeRoom).trash } ?: 0L
    // Only once it is known whether they take any, and not where it is known to free nothing: Plan and storage has it then.
    val removal = state.allowance?.takeIf { !it.versionsMakeRoom }?.let { RemovalShown.of(state.storage, it.own, false) }?.takeUnless { it.removable.all && it.removable.bytes == 0L }
    // What the server checks uploads against (StorageAllowance.free), never quota less used.
    val free = state.allowance?.let { formatSpace(it.free) + (if (it.pool != null) " in the family’s storage" else "") } ?: "little room"
    // As they are when a button is pressed: only these go again.
    fun ids() = waiting.mapTo(HashSet()) { it.id }
    val what = when (waiting.size) { 0 -> "This upload doesn’t fit"; 1 -> "“${waiting[0].name}” doesn’t fit"; else -> "These ${waiting.size} files don’t fit" }
    Column(Modifier.fillMaxWidth().padding(bottom = AlpineSpace.S4)) {
        Text("Not enough room", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp))
        // A plan whose payment failed, or that is paused, is why the room is Free's: said first (never while pooled).
        val lapsed = state.allowance?.let { PlanDisplay.of(it, state.billing).lapsed }?.let { it.room + " " } ?: ""
        val sizes = waiting.mapNotNull { it.size }
        val needs = when {
            sizes.isEmpty() || sizes.size < waiting.size -> what
            waiting.size == 1 -> "“${waiting[0].name}” needs ${formatSpace(sizes[0])}"
            else -> "${waiting.size} files need ${formatSpace(sizes.sum())} together"
        }
        Text(lapsed + (if (makeRoom) "$needs, and ${formatSpace(state.allowance!!.free)} is free. Trash counts too." else "$what, and $free is free. Trash and earlier versions count too."), style = MaterialTheme.typography.bodyMedium,
            color = alpine.inkMuted, modifier = Modifier.padding(horizontal = 24.dp).padding(bottom = AlpineSpace.S3))
        if (trash > 0) RoomOption(Icons.Outlined.Delete, "Empty Trash", if (busy == "trash") "Emptying…" else "Frees ${formatSpace(trash)}", enabled = busy == null) { emptying = true }
        if (removal != null) RoomOption(Icons.Outlined.History, "Remove earlier versions",
            if (busy == "versions") "Removing…" else if (removal.removable.bytes > 0) "Frees ${if (removal.removable.all) "" else "at least "}${formatSpace(removal.removable.bytes)}" else null, enabled = busy == null) {
            removing = removal
        }
        val nothing = trash == 0L && removal == null && state.storage != null && state.allowance != null
        if (nothing) Text("Move files you don’t need to the Trash, empty it, then try again.",
            style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = 24.dp, vertical = AlpineSpace.S2))
        Row(Modifier.align(Alignment.End).padding(end = 16.dp)) {
            TextButton(onClick = dismiss) { Text("Not now") }
            // There may be room by now, also by what another device emptied: nobody has to delete earlier versions to find out.
            if (trash == 0L && state.storage != null && state.allowance != null) TextButton(enabled = busy == null, onClick = { model.sendAgain(ids()) }) { Text("Try again") }
        }
    }
    // Some left: the sheet stays, with what is said of it.
    removing?.let { shown -> com.hushos.app.ui.account.RemoveVersionsQuestion(shown, cancel = { removing = null }) { removing = null; model.removeEarlierVersions(shown, forRoom = ids()) } }
    val asking = com.hushos.app.ui.sharing.rememberAsking<com.hushos.app.ui.drive.TrashAgain>(com.hushos.app.ui.drive.TrashPlace.Mine)
    if (emptying) EmptyOwnTrashQuestion(model, cancel = { emptying = false }) { asked -> emptying = false; model.emptyOwnTrash(asked, forRoom = ids(), asking) }
    else (asking.question as? com.hushos.app.ui.drive.TrashAgain.Everything)?.let { refused ->
        // Left at that, what went before the refusal made room all the same.
        EmptyOwnTrashQuestion(model, refused, cancel = { asking.close(); if (refused.again.gone > 0) model.roomMade(refused.forRoom) }) { asked -> asking.close(); model.emptyOwnTrash(asked, forRoom = ids(), asking) }
    }
}

@Composable
private fun RoomOption(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, detail: String?, enabled: Boolean, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = alpine.ink)
        Column(Modifier.padding(start = AlpineSpace.S4)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
    }
}

/* Whether the line that Save is off is worth a word: a check came back and none stands, or the first one has taken this long. */
@Composable
internal fun unsureSaid(model: DriveViewModel, item: com.hushos.app.data.vault.Opened, unsure: Boolean): Boolean {
    var waited by remember(item.id) { mutableStateOf(false) }
    LaunchedEffect(item.id, unsure) {
        waited = false
        if (unsure) {
            kotlinx.coroutines.delay(UNSURE_AFTER_MS)
            waited = true
        }
    }
    return unsure && (waited || model.families.answered(item))
}

internal const val UNSURE_AFTER_MS = 5_000L
