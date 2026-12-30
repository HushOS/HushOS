package com.hushos.app.ui.photos

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hushos.app.data.drive.Places
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.photos.BackupAsks
import com.hushos.app.data.photos.BackupAudience
import com.hushos.app.data.photos.BackupChoice
import com.hushos.app.data.photos.BackupDesk
import com.hushos.app.data.photos.BackupDraft
import com.hushos.app.data.photos.BackupGoal
import com.hushos.app.data.photos.BackupTakes
import com.hushos.app.data.photos.BackupView
import com.hushos.app.data.photos.PhotoBackup
import com.hushos.app.data.photos.PhotosClosed
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.transfers.SaveTargets
import com.hushos.app.data.transfers.attempt
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.account.AccountPage
import com.hushos.app.ui.account.SettingsGroup
import com.hushos.app.ui.account.SettingsRow
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.formatSpace
import com.hushos.app.ui.drive.whenText
import com.hushos.core.BackupHold
import com.hushos.core.BackupPlace
import com.hushos.core.BackupState
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * Settings › Photos as it works: `BackupDesk` behind the screens of BackupScreens.kt. The iPhone's is BackupPages.swift.
 *
 * `OPEN` keeps it out of the app until all of photo backup was gone over once more: with it false nothing leads here, so nothing
 * is ever chosen, and no photo is read or sent.
 */
object BackupPages { const val OPEN = false }

internal class BackupModel @JvmOverloads constructor(application: Application, private val desk: BackupDesk = BackupDesk(application)) : AndroidViewModel(application) {
    enum class At { INTRO, CHOICES, STATUS, WHAT, FOLDER, WHO }

    private val context get() = getApplication<Application>()

    /* The pages gone through, the one shown last. */
    var pages by mutableStateOf<List<At>>(emptyList())
        private set
    var view by mutableStateOf<BackupView?>(null)
        private set
    /* What is chosen before Turn on. */
    private var draft by mutableStateOf(BackupDraft())
    val choice get() = draft.choice
    val goal get() = draft.goal
    val fromToday get() = draft.fromToday
    var takes by mutableStateOf<BackupTakes?>(null)
        private set
    /* The older photos' question was put away: it stays on the page. */
    var putAway by mutableStateOf(false)
    var problem by mutableStateOf<String?>(null)
    /* The backup record can't be used, and Turn on needs a new one: asked first. */
    var anew by mutableStateOf(false)
    /* Another folder that others can open, chosen while backup is on: they are named before anything goes there. */
    var asked by mutableStateOf<BackupGoal?>(null)
    /* Something the person pressed is being done: no second press meanwhile. */
    var busy by mutableStateOf(false)
        private set

    // The folder picker.
    var trail by mutableStateOf<List<Places.Folder>>(emptyList())
        private set
    var folders by mutableStateOf<BackupFolders?>(null)
        private set
    private var targets: SaveTargets? = null
    private var listing: Job? = null
    private var measuring: Job? = null
    private var suggesting: Job? = null

    private var opening: String? = null
    /* The page is opened anew, maybe by another account: nothing of what was here before counts. `opening`: turned round it is the same one. */
    fun begin(opening: String) {
        if (opening == this.opening) return
        this.opening = opening
        listing?.cancel()
        targets = null
        pages = emptyList(); view = null; trail = emptyList(); folders = null; problem = null; asked = null
        viewModelScope.launch {
            withContext(Dispatchers.IO) { attempt { desk.picked(emptyList()) } }
            if (!first()) problem = Problems.SERVER
        }
        forget()
    }
    /* Nothing of the last setup is in the next. */
    private fun forget() {
        measuring?.cancel()
        suggesting?.cancel()
        mending = false
        draft = BackupDraft(); takes = null; putAway = false; anew = false
    }
    /* The page is gone: what was picked and never turned on is given back. */
    fun left() {
        opening = null
        forget()
        viewModelScope.launch { withContext(Dispatchers.IO) { attempt { desk.picked(emptyList()) } } }
    }
    /* False where the phone couldn't read what was chosen: that isn't "off", and the page stays empty until it is known. */
    suspend fun first(): Boolean = look().also { if (it && pages.isEmpty()) pages = listOf(if (view == null) At.INTRO else At.STATUS) }
    fun go(to: At) { pages = pages + to }
    /* False at the first page: Settings is behind it. */
    fun back(): Boolean {
        if (pages.size < 2) return false
        pages = pages.dropLast(1)
        return true
    }

    /* Which look is the newest: one that began before a press may end after it, and would say what was. */
    private var looks = 0
    suspend fun look(): Boolean {
        val mine = ++looks
        val now = attempt { withContext(Dispatchers.IO) { desk.look() } }.getOrElse { return false }
        if (mine != looks) return true
        // Turned off, or signed out: here or elsewhere in the app.
        if (now == null && view != null) { forget(); pages = listOf(At.INTRO) }
        view = now
        return true
    }

    /* `work` off the main thread, then the page as it is after it. `done` runs only where it said nothing was wrong. */
    private fun act(done: () -> Unit = {}, work: () -> String?) {
        if (busy) return
        busy = true
        looks++
        viewModelScope.launch {
            val said = attempt { withContext(Dispatchers.IO) { work() } }.fold({ it }, ::words)
            look()
            busy = false
            if (said == null) done() else problem = said
        }
    }
    private fun words(error: Throwable) = if (error is PhotosClosed) "HushOS can’t open this folder. Choose it again." else Problems.of(error).alone
    private fun words(saved: BackupSaved): String? = when (saved) {
        BackupSaved.Saved -> null
        // Who can open it changed meanwhile: the page shows who it is now, and is asked again.
        BackupSaved.AskAgain -> "Who can see this folder has just changed. Check it and try again."
        BackupSaved.Full -> "Too many devices back up already. Turn it off on one of them first."
        is BackupSaved.Wait -> if (saved.state == BackupState.LATER) "Update HushOS to back up photos." else Problems.SERVER
    }

    // Turning it on.

    /* The phone's own question was answered with a folder. */
    fun picked(tree: Uri) {
        // Chosen again: in the place of the one that can't be read, and the others stay.
        val lost = if (mending) view?.closed?.firstOrNull() else null
        mending = false
        fun with(all: List<Uri>) = if (tree in all) all else if (lost in all) all.map { if (it == lost) tree else it } else all + tree
        attempt { context.contentResolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION) }.onFailure { problem = words(PhotosClosed()); return }
        if (view != null) { change { it.copy(folders = with(it.folders)) }; return }
        draft = draft.copy(choice = choice.copy(folders = (choice.folders + tree).distinct()))
        if (pages.lastOrNull() == At.INTRO) go(At.CHOICES)
        measure()
        if (goal == null && suggesting?.isActive != true) suggesting = viewModelScope.launch {
            val its = attempt { withContext(Dispatchers.IO) { desk.suggested() } }.getOrElse { BackupGoal(BackupDesk.PHOTOS, unknown = true) }
            // Late, it never takes the place of one the person picked.
            if (goal == null) { draft = draft.copy(goal = its); measure() }
        }
    }
    /* The next folder picked is one that can't be read, chosen again. */
    var mending = false
    fun without(folder: Uri) {
        if (view != null) { change { it.copy(folders = it.folders - folder) }; return }
        draft = draft.copy(choice = choice.copy(folders = choice.folders - folder))
        measure()
        val left = choice.folders
        viewModelScope.launch { withContext(Dispatchers.IO) { attempt { desk.picked(left) } } }
    }
    private fun measure() {
        measuring?.cancel()
        takes = null
        // What is in the folder already doesn't count: `picked` measures once it is known.
        if (goal == null && !fromToday) return
        val (asked, today) = choice to fromToday
        measuring = viewModelScope.launch {
            attempt { withContext(Dispatchers.IO) { if (today) BackupTakes(0, 0) else desk.takes(asked.folders, asked.videos, goal?.place) } }.fold({ takes = it }) { problem = words(it) }
        }
    }
    fun start(today: Boolean) { draft = draft.copy(fromToday = today); measure() }

    /* `anew`: the person said yes to a new record. `drawn`: the folder, with who can open it, as the page had it. */
    fun turnOn(drawn: BackupGoal?, today: Boolean, anew: Boolean = false) {
        var to = drawn ?: return
        if (to != goal) return changed()
        act({ if (!this.anew) pages = listOf(At.STATUS) }) {
            if (anew) {
                words(desk.startAgain())?.let { return@act it }
                // The yes is to the new record, and to who was named.
                if (to.place != null && !to.unknown) desk.goal(to.place!!, to.group, to.name).takeIf { !it.unknown && it.question?.folders == to.question?.folders }?.let { its -> to = its; viewModelScope.launch { draft = draft.copy(goal = its) } }
            }
            // Never on an unread answer: who can open it is asked again, and shown before the next press.
            val now = if (to.unknown && to.place != null) desk.goal(to.place!!, to.group, to.name) else if (to.unknown) desk.suggested() else to
            if (now.unknown) return@act "Couldn’t check who can open ${to.name}. Try again in a moment."
            if (now != to) { viewModelScope.launch { draft = draft.copy(goal = now) }; if (now.question != null) return@act words(BackupSaved.AskAgain) }
            val saved = desk.choose(choice, now.place ?: desk.photosFolder(), now.group, now.question, today)
            if (saved == BackupSaved.AskAgain && now.place != null) desk.goal(now.place, now.group, now.name).let { viewModelScope.launch { draft = draft.copy(goal = it) } }
            if (saved.wantsNewRecord && !anew) { this.anew = true; null } else words(saved)
        }
    }

    // While it is on.

    /*
     * A press answers what was on the page it was pressed on: each hands on what it was drawn with. The page is looked at anew
     * every few seconds, and may be about another question or folder by then: that one is shown, and nothing is saved.
     */
    private fun changed() { problem = words(BackupSaved.AskAgain) }

    fun turnOff() = act({ pages = listOf(At.INTRO) }) { desk.turnOff(); null }
    fun change(to: (BackupChoice) -> BackupChoice) {
        if (view == null) { draft = draft.copy(choice = to(choice)); measure() } else act { desk.change(to); null }
    }
    fun answer(drawn: BackupView) {
        val asks = drawn.asks as? BackupAsks.Question ?: return
        if (asks != view?.asks || drawn.place != view?.place) return changed()
        act { words(desk.answer(asks.question, drawn.group)) }
    }
    fun again() = act { words(desk.startAgain()) }
    /* Just the photos it was said of, each as it was then. */
    fun anyway(drawn: BackupView) {
        val place = drawn.place ?: return
        if (place != view?.place) return changed()
        act { desk.anyway(place, drawn.found?.asked.orEmpty()); null }
    }
    fun older(all: Boolean, drawn: BackupView) {
        if (drawn.place != view?.place) return changed()
        putAway = true
        act { desk.older(drawn, all); null }
    }
    fun once() = act { PhotoBackup.once(context, asked = true); null }
    /* `elsewhere`: it lies in a folder that is in the Trash itself. */
    fun putBack(elsewhere: () -> Unit) {
        val place = view?.place ?: return
        var there = true
        act({ if (!there) elsewhere() }) { there = desk.putBack(place); null }
    }

    // The folder picker.

    fun openPicker() {
        go(At.FOLDER)
        trail = emptyList()
        list()
    }
    fun open(folder: BackupFolder) {
        val to = at[folder.id] ?: return
        trail = trail + to
        list()
    }
    /* False at the top of it. */
    fun up(): Boolean {
        if (trail.isEmpty()) return false
        trail = trail.dropLast(1)
        list()
        return true
    }
    /* The folders shown, by their ids. */
    private val at = HashMap<String, Places.Folder>()
    private fun list() {
        listing?.cancel()
        folders = null
        val here = trail.lastOrNull()
        val now = view?.let { its -> its.place?.let { BackupGoal(its.folder ?: "", it, its.group) } } ?: goal
        listing = viewModelScope.launch {
            attempt { withContext(Dispatchers.IO) { listed(here, now) } }.fold({ folders = it }) { problem = words(it) }
        }
    }
    private fun listed(here: Places.Folder?, now: BackupGoal?): BackupFolders {
        val to = targets?.takeIf { it.stands() } ?: Vault.fromShared(context)?.let { vault ->
            vault.buildCatalogue()
            SaveTargets(vault, vault.jobFamilies) { Shared.session(context) }.also { targets = it }
        } ?: throw SaveTargets.SessionEnded()
        val others = attempt { desk.others() }.getOrDefault(emptyMap())
        val own = Vault.fromShared(context) ?: throw SaveTargets.SessionEnded()
        val chosen = now?.place?.let { BackupPlace(it.space.lowercase(), it.folder.lowercase()) }
        fun row(one: Places.Folder): BackupFolder {
            // The same id in two drives is two folders.
            val its = BackupPlace((one.workspaceId ?: own.workspaceId).lowercase(), one.id.lowercase())
            val id = "${its.space} ${its.folder}"
            synchronized(at) { at[id] = one }
            return BackupFolder(id, one.name, others.entries.firstOrNull { (place, _) -> place.space.equals(its.space, true) && place.folder.equals(its.folder, true) }?.value?.joinToString(" and "), its == chosen)
        }
        fun inside(folder: Places.Folder) = to.folders(folder).map { row(Places.Folder(it.id, it.name, folder.groupId, folder.workspaceId)) }
        if (here != null) return BackupFolders(here.name, listOf(null to inside(here)), usable = true, family = here.groupId?.let { group -> to.families().firstOrNull { it.groupId == group }?.name })
        // The one picked stands first, above whose folders the others are.
        val picked = now?.place?.takeIf { now.name.isNotEmpty() }?.let { row(Places.Folder(it.folder, now.name, now.group, now.group?.let { _ -> it.space })) }
        val root = Places.Folder(own.rootId, "My files")
        return BackupFolders(null, listOf(null to listOfNotNull(picked), "My files" to inside(root).filter { it.id != picked?.id }) +
            attempt { to.families() }.getOrDefault(emptyList()).map { family -> family.name to family.folders.map(::row).filter { it.id != picked?.id } }, usable = picked != null)
    }
    fun newFolder(name: String) {
        val here = trail.lastOrNull()
        act({ list() }) {
            val vault = Vault.fromShared(context) ?: throw SaveTargets.SessionEnded()
            here?.family?.let { com.hushos.app.data.families.FamilyUploads.open(vault, it.groupId, it.workspaceId, here.id) }
            // At the top of the picker, in My files.
            vault.createFolder(here?.id ?: vault.rootId, name, drive = here?.workspaceId)
            null
        }
    }
    /* "Use this folder": who can open it is shown on its row before Turn on; once backup is on, the press is the yes to who is named here. */
    fun use(asks: (BackupGoal) -> Unit) {
        val here = trail.lastOrNull() ?: run { back(); return }
        if (busy) return
        busy = true
        viewModelScope.launch {
            val to = attempt { withContext(Dispatchers.IO) {
                desk.goal(BackupPlace(here.workspaceId ?: Vault.fromShared(context)?.workspaceId ?: throw SaveTargets.SessionEnded(), here.id), here.groupId, here.name)
            } }.getOrElse { busy = false; problem = words(it); return@launch }
            busy = false
            if (view == null) { draft = draft.copy(goal = to); measure(); back() }
            else if (to.unknown) problem = "Couldn’t check who can open ${to.name}. Try again in a moment."
            else if (to.question != null) asks(to) else move(to)
        }
    }
    fun move(to: BackupGoal) {
        val now = view?.choice ?: return
        putAway = false
        act({ pages = listOf(At.STATUS) }) { words(desk.choose(now, to.place ?: return@act null, to.group, to.question, fromToday = false)) }
    }

    companion object {
        /* What the card says, from what the desk found. */
        fun status(view: BackupView, family: String? = null): BackupStatus {
            val folder = view.folder ?: "the folder"
            when (val asks = view.asks) {
                is BackupAsks.Question -> return asks.question.folders.flatMap { it.who }.let { BackupStatus.Folder(folder, if (asks.question.first) BackupMatter.NewPhone(BackupWords.named(it, family)) else BackupMatter.MorePeople(BackupWords.named(it, family), null)) }
                BackupAsks.Update -> return BackupStatus.Folder(folder, BackupMatter.NeedsUpdate)
                BackupAsks.Again -> return BackupStatus.Folder(folder, BackupMatter.Unchecked)
                null -> Unit
            }
            if (view.place == null) return BackupStatus.Folder(folder, BackupMatter.Gone)
            val found = view.found ?: return BackupStatus.Begun
            return backupStatus(found, folder) { at -> "Last photo " + whenText(at).orEmpty().replaceFirstChar(Char::lowercase) }
                // Asked, and not yet known by whom: it can't be said now.
                ?: BackupStatus.Folder(folder, BackupMatter.Unchecked)
        }
    }
}

/* `onPlan` and `onTrash` lead to Settings' other pages. */
@Composable
internal fun BackupPages(drive: DriveViewModel, state: DriveState, onPlan: () -> Unit, onTrash: () -> Unit, onBack: () -> Unit, model: BackupModel = viewModel()) {
    val opening = rememberSaveable { UUID.randomUUID().toString() }
    LaunchedEffect(opening) { model.begin(opening) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { while (true) { delay(5_000); if (model.pages.isEmpty()) model.first() else if (model.pages.last() == BackupModel.At.STATUS && !model.busy) model.look() } } }
    // The phone's own picker, at its camera's folder where it can begin there.
    val phone = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree -> if (tree == null) model.mending = false else model.picked(tree) }
    val camera = { phone.launch(DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:DCIM/Camera")) }
    val back = { if (!(model.pages.lastOrNull() == BackupModel.At.FOLDER && model.up()) && !model.back()) { model.left(); onBack() } }
    BackHandler { back() }
    var making by retain { mutableStateOf<String?>(null) }

    val view = model.view
    val family = { group: String? -> drive.families.list?.firstOrNull { it.id == group }?.name }
    val rows = rows(model, family)
    // As they are drawn, for the press on Turn on.
    val goal = model.goal
    val today = model.fromToday || !size(model, state).fits
    val press = BackupPresses(
        onBackup = { if (!it) model.turnOff() }, onWhat = { model.go(BackupModel.At.WHAT) }, onFolder = { model.openPicker() }, onStart = { model.start(!model.fromToday) },
        onWho = { model.go(BackupModel.At.WHO) }, onVideos = { on -> model.change { it.copy(videos = on) } }, onMobileData = { on -> model.change { it.copy(mobileData = on) } },
    )
    when (model.pages.lastOrNull()) {
        null -> AccountPage("Photos", back) {}
        BackupModel.At.INTRO -> BackupIntroScreen(camera, back)
        BackupModel.At.CHOICES -> BackupChoicesScreen(rows, size(model, state), press, { model.turnOn(goal, today) }, onPlan, back)
        BackupModel.At.STATUS -> if (view != null) {
            val status = BackupModel.status(view, family(view.group))
            BackupStatusScreen(BackupWords.card(status), rows, press, actions(model, view, status, camera, onPlan, onTrash), onAnyway = { model.anyway(view) }, onBack = back)
            if (status is BackupStatus.Older && !model.putAway) BackupOlderSheet(status.photos, { model.older(all = true, view) }, { model.older(all = false, view) }) { model.putAway = true }
        }
        BackupModel.At.WHAT -> BackupWhatScreen(view?.choice?.folders ?: model.choice.folders, model::without, camera, back)
        BackupModel.At.FOLDER -> BackupFolderScreen(model.folders ?: BackupFolders(model.trail.lastOrNull()?.name, emptyList(), usable = false, reading = true, makes = false), model::open, { making = "" }, { model.use { model.asked = it } }, back)
        BackupModel.At.WHO -> BackupWhoScreen(rows.where, BackupWords.people((view?.audience as? BackupAudience.Others)?.who.orEmpty(), family(view?.group)), { model.openPicker() }, back)
    }

    model.asked?.let { to ->
        AlertDialog(
            onDismissRequest = { model.asked = null }, title = { Text("Back up to ${to.name}?") },
            text = { Text(BackupWords.consent(to.question?.folders.orEmpty().flatMap { it.who }, family(to.group)).joinToString(" ")) },
            confirmButton = { TextButton(onClick = { model.asked = null; model.move(to) }) { Text("Use this folder") } }, dismissButton = { TextButton(onClick = { model.asked = null }) { Text("Cancel") } },
        )
    }
    if (model.anew) AlertDialog(
        onDismissRequest = { model.anew = false }, title = { Text("Set up photo backup again?") },
        text = { Text("HushOS can’t use what your devices chose before. Your other devices will ask you again.") },
        confirmButton = { TextButton(onClick = { model.anew = false; model.turnOn(goal, today, anew = true) }) { Text("Set up again") } }, dismissButton = { TextButton(onClick = { model.anew = false }) { Text("Cancel") } },
    )
    making?.let { draft ->
        AlertDialog(
            onDismissRequest = { making = null }, title = { Text("New folder") },
            text = { OutlinedTextField(value = draft, onValueChange = { making = it }, singleLine = true, label = { Text("Name") }) },
            confirmButton = { TextButton(enabled = draft.isNotBlank(), onClick = { making = null; model.newFolder(draft.trim()) }) { Text("Create") } },
            dismissButton = { TextButton(onClick = { making = null }) { Text("Cancel") } },
        )
    }
    LaunchedEffect(model.problem) { model.problem?.let { drive.notify(it); model.problem = null } }
}

/* The rows as they stand: what is on, or what is chosen before Turn on. */
private fun rows(model: BackupModel, family: (String?) -> String?): BackupRows {
    val view = model.view
    val choice = view?.choice ?: model.choice
    val what = choice.folders.map(::folderName).let { if (it.size > 2) "${it.size} folders" else it.joinToString(" and ") }
    if (view == null) return model.goal.let { goal ->
        BackupRows(what, goal?.name ?: "", if (goal == null) "" else if (goal.unknown) "Couldn’t check" else BackupWords.who(goal.question?.folders.orEmpty().flatMap { it.who }), fromToday = model.fromToday, videos = choice.videos, mobileData = choice.mobileData,
            consent = BackupWords.consent(goal?.question?.folders.orEmpty().flatMap { it.who }, family(goal?.group)))
    }
    val others = when (val its = view.audience) { is BackupAudience.Others -> BackupWords.who(its.who); BackupAudience.OnlyYou -> null; BackupAudience.Unknown -> null }
    return BackupRows(what, if (view.place == null) "None" else view.folder ?: "", others ?: "Only you", others, videos = choice.videos, mobileData = choice.mobileData)
}

/* "Camera", from the phone's own id of the folder ("primary:DCIM/Camera"). */
private fun folderName(tree: Uri): String = runCatching { DocumentsContract.getTreeDocumentId(tree) }.getOrNull()?.substringAfterLast('/')?.substringAfterLast(':')?.ifEmpty { null } ?: "This phone"

private fun size(model: BackupModel, state: DriveState): BackupSize {
    val takes = model.takes ?: BackupTakes(0, 0)
    val left = state.allowance?.availableBytes
    val fits = left == null || takes.bytes <= left
    return BackupSize(takes.photos, formatSpace(takes.bytes), known = model.takes != null, free = left?.let(::formatSpace) ?: "Couldn’t check", fits = fits, room = if (fits || takes.bytes == 0L) null else (left!! / (takes.bytes / takes.photos).coerceAtLeast(1)).toInt())
}

/* What can be done about how it stands: the approved buttons, the blue one first. */
private fun actions(model: BackupModel, view: BackupView, status: BackupStatus, camera: () -> Unit, onPlan: () -> Unit, onTrash: () -> Unit): List<BackupAction> {
    val another = BackupAction("Choose another folder", { model.openPicker() })
    return when (status) {
        is BackupStatus.Older -> listOf(BackupAction("Back up all", { model.older(all = true, view) }), BackupAction("Only new ones", { model.older(all = false, view) }))
        is BackupStatus.Full -> listOf(BackupAction("Storage and plan", onPlan))
        is BackupStatus.Held -> if (status.hold == BackupHold.BATTERY) listOf(BackupAction("Back up now", { model.once() }, quiet = true)) else emptyList()
        BackupStatus.Unseen -> listOf(BackupAction("Choose the folder again", { model.mending = true; camera() }))
        is BackupStatus.Folder -> when (status.matter) {
            is BackupMatter.MorePeople -> listOf(BackupAction("Keep backing up here", { model.answer(view) }), another)
            is BackupMatter.NewPhone -> listOf(BackupAction("Keep backing up", { model.answer(view) }))
            BackupMatter.InTrash -> listOf(BackupAction("Put it back", { model.putBack(onTrash) }), another)
            BackupMatter.Gone, BackupMatter.CannotAdd, BackupMatter.CannotOpen -> listOf(another)
            BackupMatter.Unchecked -> if (view.asks == BackupAsks.Again) listOf(BackupAction("Choose again", { model.again() })) else emptyList()
            else -> emptyList()
        }
        else -> emptyList()
    }
}

/* The phone's folders that are backed up. The last one stays: turning backup off is the switch's. */
@Composable
private fun BackupWhatScreen(folders: List<Uri>, onRemove: (Uri) -> Unit, onAdd: () -> Unit, onBack: () -> Unit) = AccountPage("What to back up", onBack) {
    SettingsGroup { for (one in folders) SettingsRow(folderName(one), if (folders.size > 1) "Remove" else null, onClick = if (folders.size > 1) ({ onRemove(one) }) else null) }
    SettingsGroup { SettingsRow("Add a folder", onClick = onAdd) }
}
