package com.hushos.app.ui.drive

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.account.AppLocked
import com.hushos.app.data.account.LockKeyRead
import com.hushos.app.data.transfers.Background
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.Places
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.SharedText
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.BackgroundAsk
import com.hushos.app.ui.Button
import com.hushos.app.ui.account.LockPrompt
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.rememberBackgroundAccess
import com.hushos.tokens.AlpineSpace
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * Save to HushOS: what another app shares (files of any kind, one or many, or a browser's
 * page as a link), saved into a folder of your own drive or of a family you're in (SaveTargets:
 * each family checked here, again before anything is queued). The shared files are copied into
 * HushOS's storage as soon as the sheet opens, streamed, since the sending app's permission
 * ends with this sheet; Save hands the copies to the transfer queue, so they upload after
 * the sheet closes and show in transfers and the finished notification.
 */
class SaveViewModel(application: Application) : AndroidViewModel(application) {
    private val context get() = getApplication<Application>()

    enum class Phase { OPENING, SIGNED_OUT, LOCKED, READY, SAVING, ASK, DONE }

    /* One thing to save: its name, type and size, and the copy once it's made. */
    data class Item(val name: String, val mime: String?, val size: Long?, val copy: File? = null, val unreadable: Boolean = false) {
        val reading get() = copy == null && !unreadable
    }

    var phase by mutableStateOf(Phase.OPENING)
    val items = mutableStateListOf<Item>()
    /* "Saves the link as a file." for a browser's page; the same for shared text. */
    var note by mutableStateOf<String?>(null)
    var folder by mutableStateOf<Places.Folder?>(null)
    var problem by mutableStateOf<String?>(null)
    /* Files, once the drive answered: the picker starts there. */
    var root by mutableStateOf<Places.Folder?>(null)
    /* The families this account is an accepted member of, each with the folders it may save into: listed below Files. */
    val families = mutableStateListOf<com.hushos.app.data.transfers.SaveTargets.Family>()

    private var vault: Vault? = null
    private var targets: com.hushos.app.data.transfers.SaveTargets? = null
    /* The names queued from here, by folder (SaveTargets). */
    private val given = HashMap<String, MutableSet<String>>()
    private val dir = File(context.cacheDir, "share/${UUID.randomUUID()}")
    /* The items the queue took, by their place in `items`: a copy that isn't there any more says nothing of it, Android empties the cache too. */
    private val queued = mutableStateMapOf<Int, Unit>()
    private val waiting get() = items.withIndex().filter { (at, item) -> at !in queued && !item.unreadable }
    /* Every file read, or known not to be readable: one that fails after Save was pressed would go unsaid. */
    val canSave get() = waiting.isNotEmpty() && items.none { it.reading }
    /* Those whose copy went before the queue had it, until they are said. */
    private val lost = ArrayList<String>()
    private var started = false
    private var handed = false
    private var copying: Job? = null

    fun start(intent: Intent) {
        if (started) return
        started = true
        val uris = streams(intent)
        val text = if (uris.isEmpty()) SharedText.of(intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString(), intent.getStringExtra(Intent.EXTRA_SUBJECT)) else null
        // Locked with the sheet open, or opened by HushOS's own screen.
        viewModelScope.launch {
            AppLock.state.collect {
                if (phase == Phase.READY && shut) lockUp()
                // Beside this, which has to hear of a lock that comes while the drive is still being read.
                else if (phase == Phase.LOCKED && !shut) viewModelScope.launch { opened() }
            }
        }
        viewModelScope.launch {
            // The session store opens with Keystore work: off the main thread.
            val session = withContext(Dispatchers.IO) { runCatching { Shared.session(context) }.getOrNull() }
            if (session == null) { phase = Phase.SIGNED_OUT; return@launch }
            if (text != null) {
                val file = withContext(Dispatchers.IO) { File(dir, "0").also { it.parentFile?.mkdirs(); it.writeText(text.body) } }
                items.add(Item(text.name, "text/plain", file.length(), file))
                note = if (text.link) "Saves the link as a file." else "Saves the text as a file."
            } else {
                items.addAll(withContext(Dispatchers.IO) { uris.map(::describe) })
                copying = viewModelScope.launch(Dispatchers.IO) { copyAll(uris) }
            }
            opened()
        }
    }

    /*
     * Only content:// URIs, which the sending app grants: a file:// one (or any other scheme) would have
     * this app read a path with its own permissions, its private files included, and upload them. For
     * the same reason not this app's own providers (its decrypted copies), which it can always read.
     */
    private fun streams(intent: Intent): List<Uri> = when (intent.action) {
        Intent.ACTION_SEND -> listOfNotNull(androidx.core.content.IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE -> androidx.core.content.IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> emptyList()
    }.filter(::isContent).ifEmpty {
        // Some apps attach the files only as clip data.
        intent.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } }.orEmpty().filter(::isContent)
    }

    private fun isContent(uri: Uri) = uri.scheme.equals(android.content.ContentResolver.SCHEME_CONTENT, ignoreCase = true) &&
        uri.authority?.startsWith(context.packageName + ".") != true

    private fun describe(uri: Uri): Item {
        var name: String? = null
        var size: Long? = null
        runCatching {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    name = cursor.getString(0)
                    if (!cursor.isNull(1)) size = cursor.getLong(1)
                }
            }
        }
        val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
        val fallback = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "Shared file"
        // As the sharing app gives it, it may hold a lone surrogate: made well formed, so it uploads under a readable name.
        return Item(com.hushos.app.data.drive.wellFormed((name ?: fallback).replace('/', ' ').trim()).ifEmpty { "Shared file" }, mime, size)
    }

    /* Streamed copies, one by one, into the app's own storage (AccountStore wipes it with the cache). */
    private suspend fun copyAll(uris: List<Uri>) {
        dir.mkdirs()
        uris.forEachIndexed { index, uri ->
            val target = File(dir, index.toString())
            val ok = runCatching {
                context.contentResolver.openInputStream(uri)?.use { input -> com.hushos.app.data.transfers.WaitingCopies.copyOut(input, target) } != null
            }.getOrDefault(false)
            withContext(Dispatchers.Main) {
                items[index] = if (ok) items[index].copy(copy = target, size = target.length()) else items[index].copy(unreadable = true)
            }
            if (!ok) target.delete()
        }
    }

    /* The sheet as it goes on: the folder, or the phone's check first while HushOS is locked. */
    private suspend fun opened() {
        val look = ++looks
        problem = null
        withContext(Dispatchers.IO) { AppLock.look(context) }
        if (look != looks) return
        if (shut) return lockUp()
        val session = withContext(Dispatchers.IO) { runCatching { Shared.session(context) }.getOrNull() }
        if (look != looks) return
        // Locked since.
        if (shut) return lockUp()
        if (session == null) { phase = Phase.SIGNED_OUT; return }
        phase = Phase.READY
        chooseFolder(look)
    }

    /* Counts the drives this sheet opened, and the locks between: what was asked of one says nothing of the next. */
    private var looks = 0

    /*
     * Whether the app is locked, as the lock itself says it from its first moment. The drive this sheet opened is closed only
     * after that, on another thread: it says too late what may be shown or saved.
     */
    private val shut get() = AppLock.state.value.let { it != AppLock.State.OPEN && it != AppLock.State.OFF }

    /* Locked: what the drive said goes from the sheet, and what was shared stays. */
    private fun lockUp() {
        looks++
        folder = null
        root = null
        families.clear()
        phase = Phase.LOCKED
    }

    /* A Save that was pressed before the lock and couldn't be handed over any more: it goes on after the unlock, for that session alone. */
    private class Pressed(val folder: Places.Folder, val session: Shared.Session)
    private var pressed: Pressed? = null

    /* The app's own check, asked for in the sheet. */
    suspend fun unlock(): LockKeyRead {
        val (lock, read) = LockPrompt.read(context, LockPrompt.UNLOCK)
        if (read !is LockKeyRead.Key || lock == null) return read
        val open = withContext(Dispatchers.IO) { AppLock.unlock(context, lock, read.bytes) }
        read.bytes.fill(0)
        // What it opened, the look at the lock goes on with (`start`).
        return if (open) read else LockKeyRead.Gone
    }

    /* The sheet as it was before Save; not if the app locked while it saved. */
    private fun goOn() { if (shut) lockUp() else phase = Phase.READY }

    /* What this sheet opened is gone: the app locked meanwhile, or the session is over. */
    private suspend fun ended() {
        val locked = shut
        if (!locked && vault?.locked != true) { phase = Phase.SIGNED_OUT; return }
        lockUp()
        // Locked and opened again already: the drive is opened anew.
        if (!locked) opened()
    }

    /*
     * The folder last added to, if it's still there; otherwise Files. A family folder's only once its family is checked
     * again here (SaveTargets.open); otherwise Files. Then the families are listed for the picker. A Save still waiting
     * goes on instead, into its own folder: nothing else is looked for first, and its own check decides.
     */
    private suspend fun chooseFolder(look: Int) {
        val waits = pressed
        val last = Places.last(context)
        val result = withContext(Dispatchers.IO) {
            // attempt, not runCatching: the block suspends (withContext), and a cancelled screen is not "no folder".
            com.hushos.app.data.transfers.attempt {
                val vault = vault?.takeUnless { it.closed } ?: Vault.fromShared(context)?.also { runCatching { it.buildCatalogue() }; vault = it } ?: throw com.hushos.app.data.transfers.SaveTargets.SessionEnded()
                if (waits != null && !com.hushos.app.data.account.Auth.stillSignedIn(vault.api.session, waits.session)) throw com.hushos.app.data.transfers.SaveTargets.SessionEnded()
                val saving = targets?.takeIf { it.stands() } ?: com.hushos.app.data.transfers.SaveTargets(vault, vault.jobFamilies, given) { Shared.session(context) }.also { targets = it }
                val top = try { Places.Folder(vault.rootId, "Files") } catch (error: Exception) { if (waits != null) return@attempt waits.folder else throw error }
                withContext(Dispatchers.Main) { if (look == looks && !shut) root = top }
                if (waits != null) return@attempt waits.folder
                if (last?.family != null) {
                    // Checked as a save is: a family that's gone, refused or can't be checked now is never the place offered.
                    if (runCatching { saving.open(last) }.isSuccess) return@attempt last
                } else if (last != null) {
                    val found = try { vault.resolve(last.id) } catch (gone: NotFound) { null } catch (shut: com.hushos.app.data.drive.ItemUnreadable) { null }
                    if (found != null && found.isFolder && found.node.trashedAt == null) return@attempt Places.Folder(found.id, if (found.node.parentId == null) "Files" else found.name)
                }
                top
            }
        }
        if (phase != Phase.READY || look != looks) return
        // Locked by another thread, the sheet hears of it only after this.
        if (shut) return lockUp()
        result.onSuccess {
            folder = it
            problem = null
            if (waits != null) hand(it)
        }.onFailure { error ->
            // Locked meanwhile: not a phone that is offline.
            if (error is AppLocked || over(error)) return ended()
            // Offline: your own last folder is used as it was (the queue waits for a connection); a family's never unchecked.
            if (last != null && last.family == null) folder = last else problem = Problems.of(error).alone
        }
        loadFamilies(look)
    }

    /* The families for the picker; none when they can't be listed (your own drive still is). */
    private suspend fun loadFamilies(look: Int) {
        val saving = targets ?: return
        val found = withContext(Dispatchers.IO) { com.hushos.app.data.transfers.attempt { saving.families() } }
        if (look != looks) return
        // A save under way, or done, finds out for itself.
        found.onSuccess { families.clear(); families.addAll(it) }.onFailure { if (phase == Phase.READY && (it is AppLocked || over(it))) ended() }
    }

    /* The folders in a folder, for the picker: none in the trash, by name; a family folder's once its family is checked again. */
    suspend fun folders(folder: Places.Folder): Result<List<Opened>> = withContext(Dispatchers.IO) {
        runCatching { (targets ?: throw IllegalStateException("Signed out")).folders(folder) }
    }

    /* The session this sheet began under is over: signed out, or another one in its place, which may have closed its vault too. */
    private fun over(error: Throwable) = error is com.hushos.app.data.transfers.SaveTargets.SessionEnded || error is com.hushos.app.data.vault.SessionEnded

    /* A family folder's refusal in the family's words; anything else as the drive says it. */
    private fun words(error: Throwable): String = when (error) {
        is com.hushos.app.data.families.GroupsApiError, is com.hushos.app.data.families.FamilyFailure, is com.hushos.core.CoreException, is com.hushos.app.data.drive.Refused ->
            com.hushos.app.data.families.FamilyWords.error(error)
        else -> Problems.of(error).alone
    }

    /*
     * What counts is the press: one after the lock is refused, by the key and not by the drive, and one before it is saved whatever
     * locks meanwhile. Asked and taken in one step of the main thread.
     */
    fun save() {
        if (!canSave || AppLock.isLocked(context)) return
        hand(folder ?: return)
    }

    private fun hand(target: Places.Folder) {
        pressed = null
        val saving = targets ?: return
        val from = vault ?: return
        phase = Phase.SAVING
        problem = null
        viewModelScope.launch {
            copying?.join()
            // A copy that went meanwhile (a full phone) can't be made again here: its item says so, and the rest is saved.
            val (here, gone) = waiting.let { waiting -> withContext(Dispatchers.IO) { waiting.partition { it.value.copy?.isFile == true } } }
            gone.forEach { (at, item) -> items[at] = item.copy(unreadable = true); lost.add(item.name) }
            val saved = withContext(Dispatchers.IO) {
                com.hushos.app.data.transfers.attempt {
                    // A name the folder already has gets " (2)", as an upload in the app does; a family folder's goes as the family's upload.
                    if (here.isNotEmpty()) saving.save(target, here.map { (_, item) -> com.hushos.app.data.transfers.SaveTargets.Outgoing(item.copy!!, item.name, item.mime) }) { copy, name, mime, folderId, family ->
                        TransferQueue.upload(context, copy, name, mime, folderId, null, family, from.api.session, generation = from.ledgerGeneration)
                        queued[here.first { it.value.copy == copy }.index] = Unit
                    }
                    if (here.isNotEmpty()) Places.used(context, target)
                }
            }
            saved.exceptionOrNull()?.let { error ->
                // Locked meanwhile, whatever the error says: a request the lock cut off looks like a lost connection. The Save waits.
                // Signed out or another account mid-sheet: nothing was queued, and nothing is offered.
                if (shut || from.locked || over(error)) { pressed = Pressed(target, from.api.session); ended(); return@launch }
                // A family that's gone or refused: nothing queued, said in its words, and it isn't offered again.
                if (error is com.hushos.app.data.families.FamilyFailure && error.message == com.hushos.app.data.families.FamilyWords.NOT_IN_FAMILY) {
                    families.removeAll { it.groupId.equals(target.groupId, ignoreCase = true) }
                }
                problem = if (error is TransferQueue.NotQueued) TransferQueue.NOT_KEPT else words(error)
                goOn()
                return@launch
            }
            if (lost.isNotEmpty()) {
                problem = TransferQueue.notAddedWords(lost)
                lost.clear()
                goOn()
                return@launch
            }
            handed = true
            val notNow = context.getSharedPreferences("asked", android.content.Context.MODE_PRIVATE).getLong("background-not-now", 0L).takeIf { it > 0L }
            phase = if (Background.shouldAsk(Background.read(context), notNow, System.currentTimeMillis())) Phase.ASK else Phase.DONE
        }
    }

    /* Closed without saving, or saved (the queue moved the copies out): nothing is left behind. */
    override fun onCleared() {
        copying?.cancel()
        Thread { dir.deleteRecursively() }.start()
    }
}

@Composable
fun SaveToHushOS(model: SaveViewModel, close: () -> Unit, openApp: () -> Unit) {
    val alpine = Alpine.colors
    var picking by remember { mutableStateOf(false) }
    LaunchedEffect(model.phase) { if (model.phase == SaveViewModel.Phase.DONE) close() }
    if (model.phase == SaveViewModel.Phase.OPENING || model.phase == SaveViewModel.Phase.DONE) return
    // At its full height from the start: half way up, Save stood below the edge once there were more than four files.
    Sheet(onDismissRequest = close, full = true) {
        when {
            model.phase == SaveViewModel.Phase.SIGNED_OUT -> Column(Modifier.padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
                Text("Save to HushOS", style = MaterialTheme.typography.titleLarge)
                Text("Sign in to HushOS in the app first.", style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted)
                Button(onClick = openApp, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Open HushOS") }
            }
            model.phase == SaveViewModel.Phase.LOCKED -> Locked(model, openApp)
            model.phase == SaveViewModel.Phase.ASK -> {
                val access = rememberBackgroundAccess()
                val prefs = LocalContext.current.getSharedPreferences("asked", android.content.Context.MODE_PRIVATE)
                LaunchedEffect(access) { if (access.allSet) close() }
                BackgroundAsk(access) { prefs.edit().putLong("background-not-now", System.currentTimeMillis()).apply(); close() }
            }
            // Not once the app locked: the picker holds the folders it went through.
            picking && model.root != null -> FolderPicker(model, onPick = { model.folder = it; picking = false }, onBack = { picking = false })
            else -> Items(model, change = { picking = true })
        }
    }
}

/* App lock is on: the phone's check by itself once, then on a press. The files are being copied meanwhile. */
@Composable
private fun Locked(model: SaveViewModel, openApp: () -> Unit) {
    val scope = rememberCoroutineScope()
    var asking by remember { mutableStateOf(false) }
    var gone by remember { mutableStateOf(false) }
    suspend fun unlock() {
        if (asking) return
        asking = true
        try { gone = model.unlock() == LockKeyRead.Gone } finally { asking = false }
    }
    LaunchedEffect(Unit) { unlock() }
    Column(Modifier.padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
        Text("Save to HushOS", style = MaterialTheme.typography.titleLarge)
        if (gone) {
            Text("Sign in to HushOS in the app first.", style = MaterialTheme.typography.bodyLarge, color = Alpine.colors.inkMuted)
            Button(onClick = openApp, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Open HushOS") }
        } else {
            Button(enabled = !asking, onClick = { scope.launch { unlock() } }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Unlock") }
        }
    }
}

/*
 * The rows shown of what is saved: those that couldn't be read first and all of them, then the rest, six in all. Among more
 * than six, those still being read come next, and one of them always shows: it is what Save waits for.
 */
private fun shownFirst(items: List<SaveViewModel.Item>): List<SaveViewModel.Item> =
    if (items.size <= 6) items.sortedBy { !it.unreadable }
    else items.sortedBy { if (it.unreadable) 0 else if (it.reading) 1 else 2 }
        .take(maxOf(6, items.count { it.unreadable } + if (items.any { it.reading }) 1 else 0))

@Composable
private fun Items(model: SaveViewModel, change: () -> Unit) {
    val alpine = Alpine.colors
    val saving = model.phase == SaveViewModel.Phase.SAVING
    Column(Modifier.padding(bottom = AlpineSpace.S6)) {
        Text("Save to HushOS", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
        // What room the sheet has left: Save and the folder stay in sight below, and only the rows scroll.
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())) {
            val shown = shownFirst(model.items)
            for (item in shown) Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S6), verticalAlignment = Alignment.CenterVertically) {
                PageMark(item.name)
                Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                    Text(item.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    if (item.reading) CircularProgressIndicator(Modifier.padding(top = AlpineSpace.S1).size(16.dp).semantics { contentDescription = "Reading" }, strokeWidth = 2.dp)
                    else when {
                        item.unreadable -> "Couldn’t be read, so it won’t be saved."
                        model.note != null -> model.note
                        else -> item.size?.let(::formatBytes)
                    }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = if (item.unreadable) alpine.danger else alpine.inkMuted) }
                }
            }
            if (model.items.size > shown.size) Text("and ${model.items.size - shown.size} more", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
        }
        HorizontalDivider(color = alpine.divider, modifier = Modifier.padding(vertical = AlpineSpace.S2))
        val lock by AppLock.state.collectAsStateWithLifecycle()
        // Where it goes: the folder last added to, or Files; Change opens the picker. Not once the app locked, while it still saves.
        if (lock == AppLock.State.OPEN || lock == AppLock.State.OFF) Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = !saving && model.root != null, onClick = change).padding(horizontal = AlpineSpace.S6),
            verticalAlignment = Alignment.CenterVertically) {
            FolderMark()
            Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                Text("Save in", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                Text(model.folder?.name ?: "Finding your files", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (model.root != null) Text("Change", style = MaterialTheme.typography.labelLarge, color = alpine.primary)
        }
        model.problem?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.danger, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2)) }
        Button(
            enabled = !saving && model.folder != null && model.canSave,
            onClick = model::save,
            modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6).padding(top = AlpineSpace.S4).height(48.dp),
        ) { Text(if (saving) "Saving…" else "Save") }
    }
}

/*
 * The folders of your drive, walked from Files with a way back up, and below Files' own, each family you're in under its
 * name with its folders (a family folder walks within its family); Save here picks the one you're in.
 */
@Composable
private fun FolderPicker(model: SaveViewModel, onPick: (Places.Folder) -> Unit, onBack: () -> Unit) {
    val alpine = Alpine.colors
    val root = model.root
    var trail by remember { mutableStateOf(listOfNotNull(root)) }
    val here = trail.lastOrNull() ?: return
    var folders by remember { mutableStateOf<Result<List<Opened>>?>(null) }
    LaunchedEffect(here) { folders = null; folders = model.folders(here) }
    Column(Modifier.fillMaxWidth().heightIn(min = 480.dp)) {
        Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S2, end = AlpineSpace.S4, bottom = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
            if (trail.size > 1) IconButton(onClick = { trail = trail.dropLast(1) }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Up one folder") }
            else IconButton(onClick = onBack) { Icon(Icons.Outlined.Close, "Close") }
            Column {
                Text("Save in", style = MaterialTheme.typography.titleLarge)
                Text(here.name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Column(Modifier.weight(1f, fill = false).heightIn(max = 520.dp).verticalScroll(rememberScrollState())) {
            val list = folders
            when {
                list == null -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                list.isFailure -> Text(Problems.of(list.exceptionOrNull()!!).alone, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 40.dp, horizontal = AlpineSpace.S6))
                list.getOrThrow().isEmpty() -> Text("No folders in here.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 40.dp))
                // A family folder's folders are its family's: walked within the same family and workspace.
                else -> for (folder in list.getOrThrow()) PickerRow(folder.name) { trail = trail + Places.Folder(folder.id, folder.name, here.groupId, here.workspaceId) }
            }
            // Below Files' own: each family you're in, by its name, with the folders you may save into.
            if (here == root) for (family in model.families) {
                Subheader(family.name)
                for (folder in family.folders) PickerRow(folder.name) { trail = trail + folder }
            }
        }
        HorizontalDivider(color = alpine.divider)
        Button(
            // Not into a folder that couldn't be loaded; without a connection the save waits for one.
            enabled = folders?.exceptionOrNull()?.let(Problems::offline) != false,
            onClick = { onPick(here) },
            modifier = Modifier.fillMaxWidth().padding(AlpineSpace.S6).height(56.dp),
        ) { Text("Save here") }
    }
}

@Composable
private fun PickerRow(name: String, open: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = open).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { FolderMark() }
        Text(name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(start = AlpineSpace.S4))
        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
    }
}
