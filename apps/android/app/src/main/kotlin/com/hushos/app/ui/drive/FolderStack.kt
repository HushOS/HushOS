package com.hushos.app.ui.drive

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableIntState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.hushos.app.data.drive.ShareCopies
import com.hushos.app.data.vault.Opened

/*
 * A folder open on a screen, as it lies on the stack. `through` is the shared item it is open through, in the folder's own
 * drive; null for this account's own and a family's, which no share's end closes.
 */
@Stable
class OpenFolder(val item: Opened, through: ShareCopies.Place?, shown: Boolean = false) {
    val place = ShareCopies.Place(item.node.workspaceId, item.id)
    var through by mutableStateOf(through)
    /* That share ended, and no other one reaches the folder. */
    var ended by mutableStateOf(false)
    /* It has been on screen, or something lies over it: it is Back, or a restart, that brings it there. */
    var shown = shown

    fun saved() = listOf(place.workspaceId, place.nodeId, through?.nodeId.orEmpty()).joinToString("|")
}

/* An open folder as it is saved across a rotation or a restart: ids only, never a name or a key. */
class SavedFolder(text: String) {
    private val parts = text.split('|')
    val place = ShareCopies.Place(parts[0], parts[1])
    val through = parts[2].takeIf { it.isNotEmpty() }?.let { ShareCopies.Place(parts[0], it) }
}

/*
 * The folders a screen has open, the first one lowest. However one comes here (tapped, linked to, found again after a
 * restart), it notes the share it is open through, so that Back to it finds that again. `throughOf`: DriveViewModel.openedThrough.
 */
@Stable
class FolderStack(private val throughOf: (Opened) -> ShareCopies.Place?, private val closings: MutableIntState = mutableIntStateOf(0)) {
    /* How often folders on it closed with their share: what a screen keeps open over a folder (a menu, a picker) is keyed by it, and goes too. */
    val closed: Int get() = closings.intValue
    val folders = mutableStateListOf<OpenFolder>()
    val top: OpenFolder? get() = folders.lastOrNull()
    val size: Int get() = folders.size

    fun open(item: Opened) {
        folders.forEach { it.shown = true }
        folders.add(OpenFolder(item, throughOf(item)))
    }
    fun reopen(item: Opened, saved: SavedFolder?) {
        folders.add(if (saved == null) OpenFolder(item, throughOf(item)) else OpenFolder(item, saved.through ?: throughOf(item), shown = true))
    }
    fun back() { folders.removeAt(folders.lastIndex) }
    fun close(from: Int) { folders.removeRange(from, size); closings.intValue++ }
    fun show(items: List<Opened>) { folders.clear(); items.forEach(::open) }
}

/*
 * A folder out of what somebody shares with this account closes when that share ends, as the viewer does: its names are no
 * longer this person's to read. DriveViewModel says which ended (settleFolders, itemEnded), by the server's list of
 * shares. Those under it that ended too go with it; `leave` when the screen's first did. A viewer over it goes first, and is what the app names. An
 * editor open over it is the app's own, and stays with its text.
 */
@Composable
fun ClosesWithShare(model: DriveViewModel, state: DriveState, stack: FolderStack, leave: (() -> Unit)?) {
    DisposableEffect(stack) { model.foldersOnScreen = stack; onDispose { if (model.foldersOnScreen === stack) model.foldersOnScreen = null } }
    val lifecycle = LocalLifecycleOwner.current
    val top = stack.top
    // Back on screen: what the last answer said of it may be old by now. And opened before there was any, or out of none of its shares.
    LaunchedEffect(top) {
        if (top?.through != null && (top.shown || model.folderInDoubt() === top)) model.askSharesNow()
        top?.shown = true
    }
    val under = state.viewing != null || state.archive != null || state.reading != null
    LaunchedEffect(top, top?.ended, under) {
        if (top?.ended != true || under) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            // Shared again, or left, while the app was away.
            if (!top.ended || stack.top !== top) return@repeatOnLifecycle
            model.sayShareEnded(top.item.name, top.place, top.through)
            val stays = stack.folders.indexOfLast { !it.ended } + 1
            if (stays == 0 && leave != null) leave() else stack.close(stays)
        }
    }
}

/* A family's folders are found again in that family's workspace only (the start's), never by id alone. */
internal fun familySpaceOf(model: DriveViewModel, start: Opened?): String? = start?.takeIf { model.families.isFamilyItem(it) }?.node?.workspaceId
// A family folder's rows a removal or a refusal took away are found again from what the families hold in memory, so a
// fold or a rotation keeps the nested folder on screen, still saying so.
internal fun foundFolder(model: DriveViewModel, familySpace: String?, id: String): Opened? =
    if (familySpace != null) model.currentVault?.item(familySpace, id) ?: model.families.heldFolder(familySpace, id) else model.item(id)

/*
 * The folders BrowseScreen has open, over `start` if it has one, which close as their share ends; this draws nothing. Saved as
 * ids only (never names or keys), so a rotation, a theme or font change, or the system stopping the app in the background
 * brings you back to the same folder. After a restart the ids are found again from the catalogue; null until then.
 */
@Composable
fun rememberFolders(model: DriveViewModel, state: DriveState, start: Opened?, onLeave: (() -> Unit)?): FolderStack? {
    val at = start?.run { node.workspaceId + "|" + id }
    var savedStack by rememberSaveable(at) { mutableStateOf<List<String>>(emptyList()) }
    val familySpace = familySpaceOf(model, start)
    val closings = rememberSaveable(at) { mutableIntStateOf(0) }
    val stack = remember(at) {
        val saved = savedStack.map(::SavedFolder)
        FolderStack(model::openedThrough, closings).apply {
            start?.let { reopen(it, saved.firstOrNull()) }
            for (folder in saved.drop(size)) reopen((if (familySpace != null) foundFolder(model, familySpace, folder.place.nodeId) else model.itemIn(folder.place.workspaceId, folder.place.nodeId)) ?: break, folder)
        }
    }
    var restoring by remember(at) { mutableStateOf(stack.size < savedStack.size) }
    LaunchedEffect(at) {
        if (restoring) {
            for (folder in savedStack.map(::SavedFolder).drop(stack.size)) stack.reopen((if (familySpace != null) foundFolder(model, familySpace, folder.place.nodeId) else model.find(folder.place.nodeId, folder.place.workspaceId)) ?: break, folder)
            restoring = false
        }
        snapshotFlow { stack.folders.map(OpenFolder::saved) }.collect {
            if (restoring) return@collect
            savedStack = it
            // A family folder's way down, kept beside the drive (in memory, never saved) for a fold after a removal.
            val open = stack.folders.map { folder -> folder.item }
            if (open.firstOrNull()?.let(model.families::isFamilyItem) == true) model.families.holdStack(open)
        }
    }
    if (restoring) return null
    ClosesWithShare(model, state, stack, onLeave)
    return stack
}
