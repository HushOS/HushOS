package com.hushos.app.ui.sharing

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.viewModelScope
import com.hushos.app.data.drive.AddLinkUndo
import com.hushos.app.data.drive.AddLinkView
import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.drive.AsideFile
import com.hushos.app.data.drive.FolderAt
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.TakingIn
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.AddLinkChange
import com.hushos.app.data.vault.AddLinkChoices
import com.hushos.app.data.vault.FolderAddLinks
import com.hushos.app.data.vault.MyAddLinkEntry
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.WaitingCount
import com.hushos.app.data.vault.addLinkUrlOf
import com.hushos.app.data.vault.addLinks
import com.hushos.app.data.vault.addLinksOffered
import com.hushos.app.data.vault.createAddLink
import com.hushos.app.data.vault.myAddLinks
import com.hushos.app.data.vault.stopAddLink
import com.hushos.app.data.vault.undoAddLink
import com.hushos.app.data.vault.updateAddLink
import com.hushos.app.data.vault.waitingCounts
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.Leaving
import com.hushos.app.ui.drive.TrashPlace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.launch

/* Files sent through this person's links and not added yet, that go with a folder: asked each time, before the question. */
sealed interface WaitingLoss {
    data class Known(val files: Int) : WaitingLoss
    data object Failed : WaitingLoss

    /* Beside what else the question says. `through`: "its link". */
    fun words(through: String): String? = when (this) {
        is Known -> AddLinkWords.lost(files, through)
        Failed -> "Couldn’t check for files sent through $through."
    }
}

/* Before something that came through a link, and that can run on a computer, leaves HushOS. */
class RunAsk internal constructor(val files: List<Leaving>, val way: Way) {
    enum class Way { OPEN, SEND, DOWNLOAD }

    internal val answer = CompletableDeferred<Boolean>()
    val title: String get() = files.singleOrNull()?.let {
        when (way) {
            Way.OPEN -> "Open “${it.name}” in another app?"
            Way.SEND -> "Send a copy of “${it.name}”?"
            Way.DOWNLOAD -> "Download “${it.name}”?"
        }
    } ?: "Send copies of ${files.size} files that can run?"
    val words: String get() = when {
        files.size > 1 -> "These came through a link. Open them only if you expected them."
        // Kept before that was written down.
        files.single().byLink == null -> "Someone with a link may have added this. Open it only if you expected it."
        else -> "This came through a link. Open it only if you expected it."
    }
    val action: String get() = when (way) { Way.OPEN -> "Open"; Way.SEND -> "Send a copy"; Way.DOWNLOAD -> "Download" }
}

/*
 * Links that let whoever has them add files to a folder and see nothing of it (docs/editable-links-design.md): making and
 * managing them, taking in what came, one round a minute while the app is in front, and what is asked about it. Beside the
 * drive's own model, whose session every request belongs to.
 */
class AddLinksModel(private val model: DriveViewModel) {
    val takingIn = TakingIn()

    /* The block with the vault of the session that is here now: its answer once another is in use is nobody's. */
    private suspend fun <T> ask(block: (Vault) -> T): T {
        val session = model.families.begin() ?: throw NotAuthenticated()
        val result = model.families.inVault(session, block) ?: throw CancellationException("Another session is in use.")
        return result.getOrElse { error ->
            if (error is NotAuthenticated) model.lostSession()
            throw error
        }
    }

    /* What must end as it began, though the screen that asked closes. */
    private suspend fun <T> whole(block: suspend () -> T): T = model.familyScope.async { runCatching { block() } }.await().getOrThrow()

    // Links.

    /* How many times one was made, changed or ended here: By me reads its list again. */
    var changes by mutableStateOf(0)
        private set

    suspend fun offered(): Boolean = ask { it.addLinksOffered() }
    suspend fun linksOf(folder: Opened): FolderAddLinks = ask { it.addLinks(folder) }
    /* None where the server has no such links. */
    suspend fun mine(): List<MyAddLinkEntry> = ask { if (it.addLinksOffered()) it.myAddLinks() else emptyList() }
    suspend fun urlOf(link: AddLinkView, workspaceId: String): String = ask { it.addLinkUrlOf(link, workspaceId) }

    /* A link being made, and what came of it, until the sheet that asked has said so. */
    class Making(val folderId: String) { var came by mutableStateOf<Result<Pair<AddLinkView, String>>?>(null); internal set }
    var making by mutableStateOf<Making?>(null)

    fun startMaking(folder: Opened, choices: AddLinkChoices) {
        if (making?.folderId == folder.id) return
        val run = Making(folder.id)
        making = run
        model.familyScope.launch {
            run.came = runCatching { ask { vault -> vault.shareableAsFamily(folder); vault.createAddLink(folder, choices) }.also { changes++ } }
        }
    }

    suspend fun change(link: AddLinkView, folder: Opened, change: AddLinkChange): AddLinkView = whole {
        ask { it.updateAddLink(link, folder.node.workspaceId, change) }.also { changes++ }
    }

    /*
     * Turns one off, with `undo` what it did too, and says how it went. `ended`: it was over already. Nothing it did opens
     * anything, so no key changes with it.
     */
    suspend fun end(linkId: String, folder: Opened, undo: AddLinkUndo?, ended: Boolean) = whole {
        try {
            val ws = folder.node.workspaceId
            val trashed = if (undo != null) ask { it.undoAddLink(undo, ws) } else { ask { it.stopAddLink(linkId, ws) }; 0 }
            model.notify((if (ended) "Changes undone" else "Link turned off") + if (trashed > 0) ". ${AddLinkWords.files(trashed)} moved to the Trash." else "")
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            model.notifyUntilRead((if (ended) "Couldn’t undo it. " else "Couldn’t turn the link off. ") + say(error))
        }
        changes++
        // As it stands now, done or not: an undo that was cut off has turned the link off first, and may have done part.
        if (undo != null) { model.liveSync(); model.refresh(folder.id) }
        model.refreshAccess()
    }

    fun say(error: Throwable): String = if (error is FamilyFailure) FamilyWords.error(error) else Problems.say(error, "Try again.")

    // Taking in.

    /* One look, by itself or as the person asked. Its failure is only the person's to hear when they did. */
    private suspend fun takeIn(asked: Boolean) {
        val session = model.families.begin() ?: return
        try {
            takingIn.round(session.owner, asked, { model.families.current(session) }) { folder -> model.refresh(folder.id) }
        } catch (error: NotAuthenticated) {
            if (model.families.current(session)) model.lostSession()
            throw error
        }
    }

    /* Beside the live sync: skipped while the last look still runs, and until this phone's copy of the drive is whole (the vault asks). */
    fun look() {
        if (model.state.value.unreachable) return
        model.familyScope.launch { try { takeIn(asked = false) } catch (error: Exception) { error.rethrowIfCancelled() } }
    }

    /* What the person said of files that were set aside, and another go at once. */
    suspend fun addAside(files: List<AsideFile>, to: FolderAt? = null) = whole {
        if (to != null) takingIn.choose(files, to) else takingIn.agree(files)
        takeIn(asked = true)
    }

    suspend fun deleteAside(files: List<AsideFile>) = whole {
        val session = model.families.begin() ?: throw NotAuthenticated()
        takingIn.delete(files, session.owner) { model.families.current(session) }
        model.refreshStorage(); model.refreshAccount()
    }

    /* The top folder of one's own files, or of a family's folder it may change: where another folder is chosen from. */
    fun topFolder(workspaceId: String): String? {
        val state = model.state.value
        if (workspaceId.equals(state.ownWorkspace, ignoreCase = true)) return state.rootId
        return if (model.families.writable(workspaceId)) model.families.topFolder(workspaceId)?.id else null
    }

    /* What was for a family's folders goes with them. */
    fun forgetIn(workspaces: Collection<String>) {
        val gone = workspaces.mapTo(HashSet()) { it.lowercase() }
        takingIn.keepOnly { it !in gone }
    }

    /* A sign-out, or a session that ended. */
    fun reset() {
        takingIn.forget()
        agreed.clear()
        running?.answer?.complete(false)
        running = null
        making = null
    }

    // What a deletion takes with it.

    private suspend fun loss(goes: (WaitingCount) -> Boolean): WaitingLoss = try {
        WaitingLoss.Known(ask { it.waitingCounts() }.filter(goes).sumOf { it.files })
    } catch (error: Exception) { error.rethrowIfCancelled(); WaitingLoss.Failed }

    suspend fun lossOfFolder(workspaceId: String): WaitingLoss = workspaceId.lowercase().let { id -> loss { it.workspaceId == id } }

    /* Of these rows of the Trash; null for the whole of one's own, which the server empties with what the list doesn't show. */
    suspend fun lossOfTrash(rows: List<TrashItem>?): WaitingLoss {
        if (rows == null) {
            val own = model.state.value.ownWorkspace?.lowercase() ?: return WaitingLoss.Failed
            return loss { it.workspaceId == own && it.trashed.isNotEmpty() }
        }
        val folders = rows.filter { it.item.isFolder }.mapTo(HashSet()) { it.item.id.lowercase() }
        return if (folders.isEmpty()) WaitingLoss.Known(0) else loss { one -> one.trashed.any { it in folders } }
    }

    /* With an item that doesn't open here: it is still in its folder, so by the way down to each link's. */
    suspend fun lossWith(item: NodeView): WaitingLoss = if (item.isFolder) loss { it.isIn(item) } else WaitingLoss.Known(0)

    /* In a family's folders, by the family's own list of them: one may not be open on this phone. */
    suspend fun lossOfFamily(groupId: String): WaitingLoss = try {
        val waiting = ask { it.waitingCounts() }
        if (waiting.isEmpty()) WaitingLoss.Known(0) else {
            val folders = ask { it.families.folderWorkspaces(groupId) }
            WaitingLoss.Known(waiting.filter { it.workspaceId in folders }.sumOf { it.files })
        }
    } catch (error: Exception) { error.rethrowIfCancelled(); WaitingLoss.Failed }

    // A file that can run.

    /* The question on screen, and the versions agreed to for as long as the app runs with this session. */
    var running by mutableStateOf<RunAsk?>(null)
        private set
    /* The tap that asked it, when it was one (DriveViewModel.withItsScreen). */
    private var askedBy: Tap? = null
    private val agreed = HashSet<String>()

    /* One tap that may ask before its file goes: only its own question keeps it going when its screen is made again. */
    class Tap : kotlin.coroutines.AbstractCoroutineContextElement(Tap) { companion object Key : kotlin.coroutines.CoroutineContext.Key<Tap> }

    fun asks(tap: Tap): Boolean = running != null && askedBy === tap

    /*
     * The one way out of HushOS for a file: `go` hands these to another app once the person said yes to those that ask. They are
     * the files as they go, so a row fetched as something else than was tapped, or a kept copy, is asked about as what it is.
     * `go` says whether another app was started: only then is a copy given away. It holds them from this call on, not from when the
     * launch runs: whoever asked lets go right after. Nothing goes that the app lock took meanwhile, or while it is up.
     */
    fun handOver(files: List<Pair<android.net.Uri, Leaving>>, way: RunAsk.Way, go: () -> Boolean) {
        val copies = files.mapNotNull { model.useCopy(it.first) }
        model.viewModelScope.launch {
            if (!mayLeave(files.map { it.second }, way) || com.hushos.app.data.account.AppLock.isLocked(model.getApplication())) return@launch
            if (!copies.all { it.stands }) return@launch model.notify("Couldn’t open “${files[0].second.name}”. Try again.")
            if (go()) for (copy in copies) copy.given()
        }.invokeOnCompletion { for (copy in copies) copy.close() }
    }

    /* Once for a name and version of a file; false: nothing goes on. By itself only ahead of a fetch, to save it: `handOver` asks as they go. */
    suspend fun mayLeave(files: List<Leaving>, way: RunAsk.Way): Boolean {
        val asked = files.filter { it.asks && it.key !in agreed }
        if (asked.isEmpty()) return true
        val question = RunAsk(asked, way)
        // One question at a time: a newer one takes the place of the last, which goes no further.
        running?.answer?.complete(false)
        running = question
        askedBy = kotlin.coroutines.coroutineContext[Tap]
        try {
            if (!question.answer.await()) return false
            asked.mapTo(agreed) { it.key }
            return true
        } finally { if (running === question) { running = null; askedBy = null } }
    }

    fun answerRun(ask: RunAsk, yes: Boolean) { ask.answer.complete(yes) }
}
