package com.hushos.app.ui.viewers

import com.hushos.app.data.vault.ChangesShown
import android.content.Context
import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Redo
import androidx.compose.material.icons.automirrored.outlined.RotateLeft
import androidx.compose.material.icons.automirrored.outlined.RotateRight
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.filled.Rectangle
import androidx.compose.material.icons.outlined.BorderColor
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Crop
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CropSquare
import androidx.compose.material.icons.outlined.Flip
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.LocationOff
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.NorthEast
import androidx.compose.material.icons.outlined.PhotoSizeSelectLarge
import androidx.compose.material.icons.outlined.Save
import androidx.compose.material.icons.outlined.TextFields
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.editor.EditSession
import com.hushos.app.data.editor.ImageCropping
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageMarking
import com.hushos.app.data.editor.ImageRender
import com.hushos.app.data.editor.ImageSave
import com.hushos.app.data.editor.ImageSaved
import com.hushos.app.data.editor.PictureEdit
import com.hushos.app.data.editor.PictureLookup
import com.hushos.app.data.editor.PictureWork
import com.hushos.app.data.editor.SaveSession
import com.hushos.app.data.editor.TextEditing
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.editor.TextSaved
import com.hushos.app.data.editor.keepPicture
import com.hushos.app.data.editor.keptPicture
import com.hushos.app.data.editor.removePicture
import com.hushos.app.data.transfers.ImageClean
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.transfers.RoomWait
import com.hushos.app.data.transfers.SaveRunJournal
import com.hushos.app.data.transfers.SaveRunStopped
import com.hushos.app.data.transfers.SaveRuns
import com.hushos.app.data.transfers.ToolFailed
import com.hushos.app.data.transfers.ToolRuns
import com.hushos.app.data.transfers.VaultSaveWriter
import com.hushos.app.data.transfers.toolReader
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.HistoryPurge
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.VaultHistory
import com.hushos.app.data.vault.versionsNow
import com.hushos.app.data.vault.whole
import com.hushos.app.ui.Button
import com.hushos.app.ui.sharing.sharingNow
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.SheetRow
import com.hushos.app.ui.drive.FolderCapabilities
import com.hushos.app.ui.drive.FolderPlace
import com.hushos.app.ui.drive.placeOf
import com.hushos.core.EditedMark
import com.hushos.core.ImageEditOp
import com.hushos.core.RunControl
import com.hushos.core.toolWatchdogMillis
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max
import kotlin.math.roundToInt

/* The image editor's words beyond the contract's (ImageEditing) and the text editor's (EditorWords). */
object ImageEditorWords {
    const val RESTORED = "Your unsaved changes are back."
    const val CROP = "Crop"
    const val CUSTOM = "Custom"
    const val SWAP = "Swap width and height"
    const val RATIO = "Ratio"
    const val ROTATE_LEFT = "Rotate left"
    const val ROTATE_RIGHT = "Rotate right"
    const val FLIP_HORIZONTAL = "Flip horizontally"
    const val FLIP_VERTICAL = "Flip vertically"
    const val RESIZE = "Resize"
    const val REDACT = "Redact"
    const val ARROW = "Arrow"
    const val BOX = "Box"
    const val HIGHLIGHTER = "Highlighter"
    const val TEXT = "Text"
    const val UNDO = "Undo"
    const val MORE = "More"
    const val REDO = "Redo"
    const val APPLY = "Apply"
    const val ALL_TOOLS = "All tools"
    const val COLOUR = "Colour"
    const val CUSTOM_COLOUR = "Custom colour"
    const val THICKNESS = "Thickness"
    const val SIZE = "Size"
    const val EDIT_TEXT = "Edit text"
    const val DUPLICATE = "Duplicate"
    const val FRONT = "Bring to front"
    const val FORWARD = "Bring forward"
    const val BACKWARD = "Send backward"
    const val BACK = "Send to back"
    const val DELETE = "Delete"
    const val ROTATE = "Rotate"
    const val MOVE_UP = "Move up"
    const val MOVE_DOWN = "Move down"
    const val MOVE_LEFT = "Move left"
    const val MOVE_RIGHT = "Move right"
    const val DONE = "Done"
    const val OK = "OK"
    const val WIDTH = "Width"
    const val HEIGHT = "Height"
    const val FREE = "Free"
    const val SQUARE = "Square"
}

/*
 * Who can open `item` as things stand now, for the save's question and its confirmation (the contract's "Location case" and
 * "Replace and delete"): a family folder's or someone else's share is shared ("People who can open this folder"); in the own
 * drive, the people and links on the file and every folder above it, asked of the server for this save (Vault.sharingNow),
 * not what the screens last heard, under the vault the editor opened with. Throws when there is no answer.
 */
suspend fun imageSharing(model: DriveViewModel, vault: Vault, item: Opened): ImageEditing.Sharing {
    val place = placeOf(model, model.state.value, item)
    val own = if (place is FolderPlace.Mine) withContext(Dispatchers.IO) { vault.sharingNow(item) } else null
    return imageSharingIn(place) { own ?: ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER) }
}

/*
 * The same, from where the file is: a family folder's or someone else's share is shared with "People who can open this
 * folder"; the own drive asks `own`. Replace and delete is offered wherever an earlier version may be deleted here
 * (FolderCapabilities.change: a writable family folder too) and every version is this person's to delete (`decide`); the vault checks the family's write gate again before each
 * deletion (Vault.discardVersion, familyTarget).
 */
fun imageSharingIn(place: FolderPlace, own: () -> ImageEditing.Sharing): ImageEditing.Sharing {
    val purges = FolderCapabilities.of(place).change
    return when (place) {
        is FolderPlace.Family, is FolderPlace.Shared -> ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER, purges)
        is FolderPlace.Mine -> own().copy(purges = purges)
    }
}

/*
 * One image editing session (editing milestone 3; docs/editing-design.md section 2, the web's image editor, iOS's
 * ImageEditorScreen): the file's current version read again from the server into memory (never a file), shown upright and
 * brought down for the screen, every gesture recorded as an operation at full resolution (the core's ImageEditOp), Undo and
 * Redo over the list. Save renders the original bytes at full resolution in a tool run (ImageRender, ToolRuns: the budget,
 * a cancel) and saves through the save path (ImageSave over SaveRuns), as the contract decides (ImageEditing.mode). Held by
 * the view model, so a rotation keeps it; every path that ends a session ends this one (`end`). What is unsaved is put away, sealed, only as the app lock takes the keys (`keepNow`).
 */
class ImageEdit(val item: Opened, private val context: Context, private val scope: CoroutineScope, opening: Vault,
                current: () -> Vault?, private val sharing: suspend (Vault, Opened) -> ImageEditing.Sharing, private val saved: (parentId: String?) -> Unit,
                private val lane: com.hushos.app.data.editor.DraftLane,
                private val refused: (com.hushos.app.data.drive.Shared.Session?) -> Unit = {}, private val resumed: Boolean = false,
                /* Whether a save of the file may go, as the text editor's (TextEdit.saves). */
                private val saves: (Opened) -> () -> Boolean = { { true } },
                /* As the text editor's (TextEdit.ends). */
                val ends: Long = com.hushos.app.data.families.FamilyEnds.count.value) {
    private val drafts = DraftStore.of(context)
    /* The drafts' generation as this editor opened: after a wipe since, nothing of it is kept. */
    private val asked = drafts.generation
    /* The changes kept for the lock: what this session has on the disk now, whether a write of them is on its way, and whether they are given up. */
    private var putAway: PictureEdit? = null
    private var puttingAway = false
    private var givenUp = false
    /* The version the picture came from. After a lock `source` may be of another one, and nothing vouches for the picture then. */
    private var pictureFrom by mutableStateOf<String?>(item.node.currentVersion?.id)
    private val contentUnknown: Boolean get() = pictureFrom != source.node.currentVersion?.id
    /* The same for the header's row, until a save of this picture moved it on. */
    val markUnknown: Boolean get() = contentUnknown && marked.node.currentVersion?.id == source.node.currentVersion?.id
    private val signedIn = com.hushos.app.data.drive.Shared.session(context)
    private val session = EditSession(opening, current)

    private fun sessionRefused(error: Throwable?): Boolean {
        var cause = error
        while (cause != null) {
            if (cause is NotAuthenticated || (cause is SaveRunStopped && cause.sessionRefused)) {
                refused(signedIn)
                return true
            }
            cause = cause.cause
        }
        return false
    }

    sealed interface Phase {
        data object Loading : Phase
        data class Failed(val words: String, val retry: Boolean) : Phase
        data object Editing : Phase
    }

    /* Someone else's version is current (null: the file is gone from its folder); `plan` the save it stopped, of `edit`. */
    data class Stale(val currentVersionId: String?, val plan: ImageEditing.Plan, val edit: PictureEdit)

    /* The save's question, and who could open the file then. */
    /* `edit`: what the question describes, rendered by the save it confirms, on top of `onTopOf` after a stale save. `changes`: the file's, as they were then. */
    data class Question(val mode: ImageEditing.SaveMode.Ask, val sharing: ImageEditing.Sharing, val edit: PictureEdit, val onTopOf: String? = null, val changes: ChangesShown? = null)

    var phase by mutableStateOf<Phase>(Phase.Loading); private set
    /* The file a save writes: the one opened, or the new file a save made. */
    var target by mutableStateOf(item); private set
    /* The row whose verdict the header shows: the one read, moved on only by a row listing the version a save published. */
    var marked by mutableStateOf(item); private set
    private var destination = TextEditing.Destination.of(item)
    /* Save makes a new file at the top of the person's own files, as the text editor's does then (TextEdit.toMine). */
    val toMine: Boolean get() = folderGone || unchangeable != null
    private var folderGone by mutableStateOf(false)
    /* Why the file can't be changed where it is, by what the server listed last; null `may` leaves it as it was (it can't be told now). */
    var unchangeable by mutableStateOf<String?>(null); private set
    fun mayChange(may: Boolean?, why: String?, unsure: Boolean = false, said: Boolean = unsure) {
        if (may != null) unchangeable = why.takeIf { !may }
        this.unsure = unsure
        unsureSaid = said
    }
    /* Its family couldn't be checked, or was refused: Save is off and a notice says why, with Try again; the changes stay. */
    var unsure by mutableStateOf(false); private set
    private var unsureSaid by mutableStateOf(false)
    val savable: Boolean get() = !unsure || toMine
    /* Not over a crop: nothing is saved from there, and a line that comes by itself could move its handles. */
    val saysUnsure: Boolean get() = !savable && unsureSaid && !cropping
    private var startedFrom: String? = item.node.currentVersion?.id
    private var saveSession = SaveSession()
    /* The row the bytes were read from: a new file is signed as it is. */
    private var source by mutableStateOf(item)
    /* The opened photo's name: a new file's is made from it, whatever `source` became since. */
    private var photo: String = item.name

    /* The source's bytes, in memory only, for the whole session (a save renders from them); zeroed at the end. */
    @Volatile private var bytes: ByteArray? = null
    /* The source's kind, and whether it has a video beside its picture (ImageClean). */
    var kind by mutableStateOf<ImageEditing.Kind?>(null); private set
    private var motion by mutableStateOf(false)
    /* The file being written is the one opened and is never written over (ImageEditing.savedApart): the first save is a new file. */
    var apart by mutableStateOf(false); private set
    /* What that save makes, for the menu. */
    val apartNote get() = if (!apart) null else if (motion) ImageEditing.MOTION_NOTE else ImageEditing.HEIC_NOTE
    /* The source's upright size at full resolution. */
    private var fullWidth = 0
    private var fullHeight = 0
    /* The screen's copy of the source, upright, never drawn on (each rendering draws on a copy). */
    @Volatile private var screenBase: Bitmap? = null

    /*
     * The operations with Undo and Redo, the checkbox, the edit a save's question holds, the selected mark and the text being typed; null
     * until the image is open. Session memory, held by the view model, so a rotation or an unfold loses none of it.
     */
    var marking by mutableStateOf<ImageMarking?>(null); private set
    val operations: List<ImageEditOp> get() = marking?.operations ?: emptyList()
    /*
     * What this session saved (ImageEditing.SaveRecord): the edit as last saved, so Save sends nothing and Close asks
     * nothing while it is unchanged, and the versions it knows, so a save asks only about what another may still show.
     */
    private var record by mutableStateOf(ImageEditing.SaveRecord(1, 1, null, hasLocation = false))
    val edited: Boolean get() = marking?.let { it.edit != record.edit } == true
    /* Remove location and camera details: off each time the editor opens, a change to save of its own. */
    val removeDetails: Boolean get() = marking?.list?.removeDetails == true
    val canUndo: Boolean get() = marking?.let { it.list.canUndo || (it.typing != null && it.list.held == null) } == true
    val canRedo: Boolean get() = marking?.list?.canRedo == true

    /* The image as edited so far, for the screen, and the list it shows: behind by a moment after a change. */
    var shown by mutableStateOf<ImageBitmap?>(null); private set
    var shownFor by mutableStateOf<List<ImageEditOp>>(emptyList()); private set

    /* The picture under and over one mark, and the list they were drawn from. */
    class Layers(val below: ImageBitmap, val above: ImageBitmap?, private val index: Int, private val others: List<ImageEditOp>) {
        /* Whether they are still what is under and over the mark at `at` of `list`, whatever became of the mark. */
        fun holds(list: List<ImageEditOp>, at: Int) = at == index && at in list.indices && list.filterIndexed { i, _ -> i != at } == others
    }

    var layers by mutableStateOf<Layers?>(null); private set
    /* The finished picture's pixels in one dp, where a copy of a mark is set off by some. */
    var unit = 1.0
    /* The size the operations leave the image at, at full resolution. */
    val size: IntSize get() = marking?.size?.let { IntSize(it.first, it.second) } ?: IntSize(0, 0)

    /* The crop being chosen; null otherwise. */
    var crop by mutableStateOf<ImageCropping?>(null); private set
    val cropping: Boolean get() = crop != null
    /* The Resize dialog's width and height as typed, in session memory as the rest. */
    var resizeDraft by mutableStateOf<Pair<String, String>?>(null)
    val resizing: Boolean get() = resizeDraft != null

    fun openResize() {
        marking?.settle()
        resizeDraft = size.width.toString() to size.height.toString()
    }

    fun cancelResize() {
        resizeDraft = null
    }

    var saving by mutableStateOf(false); private set
    /* Who can open the file is being asked for a save (`decide`): the edit can't change, and a close lets go of it. */
    var deciding by mutableStateOf(false); private set
    val busy: Boolean get() = saving || deciding
    var status by mutableStateOf<String?>(null); private set
    var failure by mutableStateOf<String?>(null); private set
    var stale by mutableStateOf<Stale?>(null); private set
    var question by mutableStateOf<Question?>(null); private set
    var confirming by mutableStateOf<Question?>(null); private set
    var closing by mutableStateOf(false); private set
    var closeAfter by mutableStateOf<Boolean?>(null); private set
    /* A Replace and delete saved but left earlier versions: shown until the person acknowledges it. */
    var purgeLeft by mutableStateOf(false); private set
    /* What the purge alert says: an earlier version left, or a server too old to delete under a version. */
    var purgeWords by mutableStateOf(ImageEditing.PURGE_LEFT)

    private var work: Job? = null
    private var reading: RunControl? = null
    private var renderJob: Job? = null
    private var layerJob: Job? = null
    private var saveJob: Job? = null
    private var asking: Job? = null

    /* Who waits with the save where the drive makes room first, and whether it does so now. */
    private var room = RoomWait()
    var makingRoom by mutableStateOf(false); private set
    private fun waits() = RoomWait(making = { now ->
        makingRoom = now
        // Closed, or the app about to lock, before it came to wait: asked again, now that it does.
        if (now) scope.launch {
            if (closing) room.end()
            com.hushos.app.data.account.AppLock.putAwayAgain(context)
        }
    }).also { room = it }

    private fun writer(vault: Vault, waits: RoomWait? = null) = VaultSaveWriter(vault, waits = waits) { Auth.storage(context) }

    /* The device's memory and the app's heap: the decode cap, and how much of the heap a source and a result may take. */
    private val memory: Pair<Long, Long> by lazy {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val total = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        total to ((if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20)
    }

    private class Loaded(val file: Opened, val bytes: ByteArray, val kind: ImageEditing.Kind, val decoded: ImageRender.Decoded, val located: Boolean, val motion: Boolean,
                         val kept: PictureWork? = null)

    private fun loaded(file: Opened, read: ByteArray, deviceMemory: Long, kept: PictureWork? = null): Loaded {
        // One frame is drawn and saved: an animated image would lose the rest, so it never opens for editing.
        if (ImageEditing.animated(read)) throw Refusal(ImageEditing.ANIMATED, false)
        val kind = ImageEditing.kind(read) ?: throw Refusal(ImageEditing.FAILED, false)
        val decoded = try {
            ImageRender.decode(read, ImageEditing.maxPixels(deviceMemory), ImageRender.SCREEN_LONGEST)
        } catch (refused: ImageRender.Refused) {
            throw Refusal(if (refused.code == "too-many-pixels") ImageEditing.TOO_LARGE else ImageEditing.FAILED, false)
        }
        return Loaded(file, read, kind, decoded, ImageEditing.hasLocation(read), com.hushos.app.data.transfers.ImageClean.isMotionPhoto(read), kept)
    }

    private class Refusal(val words: String, val retry: Boolean) : Exception(words)

    /*
     * The file as the server lists it now, read afresh into memory: a save renders these bytes. Changes the app lock put away come back
     * first, with the picture they were made on: nothing is asked of the server for them.
     */
    fun load(from: Opened = target) {
        work?.cancel()
        phase = Phase.Loading
        reading?.cancel()
        val control = RunControl(toolWatchdogMillis(), null)
        reading = control
        val token = session.take() ?: return
        val vault = token.owner
        val (deviceMemory, heap) = memory
        work = scope.launch {
            // Another editor's too: changes discarded a moment ago are still being removed.
            lane.settled()
            val opened = withContext(Dispatchers.IO) {
                runCatching {
                    if (givenUp && !vault.removePicture(drafts, from)) throw Refusal(ImageEditing.FAILED, true)
                    when (val looked = vault.keptPicture(drafts, from)) {
                        PictureLookup.Absent -> {}
                        PictureLookup.Unavailable -> throw Refusal(ImageEditing.FAILED, true)
                        is PictureLookup.Found -> return@runCatching try {
                            loaded(from, looked.bytes, deviceMemory, looked.work)
                        } catch (_: Throwable) {
                            // It opened before: it is still there for the next try, and never given up for the file as it is now.
                            throw Refusal(ImageEditing.FAILED, true)
                        }
                    }
                    val file = writer(vault).editTarget(from, destination).second ?: throw Refusal(ImageEditing.FAILED, true)
                    if ((file.size ?: 0L) > ImageEditing.MAX_BYTES) throw Refusal(ImageEditing.TOO_LARGE, false)
                    val refusedRead = AtomicReference<NotAuthenticated?>(null)
                    val read = try {
                        vault.toolReader(file, control, refused = refusedRead).use { reader ->
                            if (reader.size().toLong() > ImageEditing.MAX_BYTES) throw Refusal(ImageEditing.TOO_LARGE, false)
                            ImagesPdf.readWhole(reader.size().toLong(), maxBytes = heap / 3) { offset, length ->
                                reader.readAt(offset.toULong(), length.toULong())
                            }
                        }
                    } catch (refusal: Refusal) {
                        throw refusal
                    } catch (_: ImagesPdf.Images.Refused) {
                        throw Refusal(ImageEditing.TOO_LARGE, false)
                    } catch (error: Exception) {
                        throw refusedRead.get() ?: error
                    } finally {
                        control.finish()
                    }
                    loaded(file, read, deviceMemory)
                }
            }
            if (sessionRefused(opened.exceptionOrNull())) return@launch
            if (!session.live(token)) {
                opened.getOrNull()?.bytes?.fill(0)
                return@launch
            }
            val loaded = opened.getOrElse { error ->
                phase = (error as? Refusal)?.let { Phase.Failed(it.words, it.retry) } ?: Phase.Failed(if (com.hushos.app.data.platform.Problems.refusedAsOld(error)) com.hushos.app.data.platform.Problems.UPDATE else ImageEditing.FAILED, true)
                return@launch
            }
            letGoOfBytes()
            bytes = loaded.bytes
            target = loaded.file
            marked = loaded.file
            source = loaded.file
            val kept = loaded.kept
            givenUp = false
            putAway = kept?.changes
            photo = kept?.photo ?: loaded.file.name
            startedFrom = kept?.base ?: loaded.file.node.currentVersion?.id
            pictureFrom = if (kept == null) startedFrom else kept.source
            if (kept != null) destination = kept.parent?.let { TextEditing.Destination(loaded.file.node.workspaceId, it) }
            saveSession = SaveSession()
            kind = loaded.kind
            motion = loaded.motion
            apart = kept?.apart ?: ImageEditing.savedApart(loaded.kind, loaded.motion)
            fullWidth = loaded.decoded.width
            fullHeight = loaded.decoded.height
            screenBase = loaded.decoded.bitmap
            marking = ImageMarking(fullWidth, fullHeight, ImageRender::textWidth).also { marks -> kept?.let(marks::restore) }
            record = kept?.let { ImageEditing.SaveRecord(fullWidth, fullHeight, loaded.located, it, ImageRender::ink) }
                ?: ImageEditing.SaveRecord(fullWidth, fullHeight, startedFrom, loaded.located, ImageRender::ink)
            if (kept != null && !resumed) status = ImageEditorWords.RESTORED
            purgeLeft = false
            crop = null
            layers = null
            stale = null
            failure = null
            phase = Phase.Editing
            render()
        }
    }

    /* The screen's copy drawn again with the operations, off the main thread; a newer list replaces one still drawing. */
    fun render() {
        val base = screenBase ?: return
        val list = marking?.list?.operations ?: return
        renderJob?.cancel()
        renderJob = scope.launch {
            val drawn = withContext(Dispatchers.Default) {
                val job = coroutineContext.job
                runCatching {
                    val copy = base.copy(base.config ?: Bitmap.Config.ARGB_8888, true)
                    ImageRender.apply(copy, list, screenScale(base)) { if (!job.isActive) throw CancellationException() }.first
                }.getOrNull()
            } ?: return@launch
            if (marking?.list?.operations != list) return@launch
            shown = drawn.asImageBitmap()
            shownFor = list
            layer()
        }
    }

    private fun screenScale(base: Bitmap) = ImageRender.Scale(base.width.toDouble() / fullWidth, base.height.toDouble() / fullHeight)

    /*
     * The picture under and over the selected mark, off the main thread, once for each place in the list: whatever becomes of
     * the mark there, it is drawn between them, at the finger's speed (ImageStage).
     */
    fun layer() {
        val base = screenBase ?: return
        val list = marking?.list?.operations ?: return
        val index = marking?.selected?.takeIf { it in list.indices } ?: return
        if (layers?.holds(list, index) == true) return
        layerJob?.cancel()
        layerJob = scope.launch {
            val drawn = withContext(Dispatchers.Default) {
                val job = coroutineContext.job
                runCatching { ImageRender.layers(base, screenScale(base), list, index) { if (!job.isActive) throw CancellationException() } }.getOrNull()
            } ?: return@launch
            layers = Layers(drawn.below.asImageBitmap(), drawn.above?.asImageBitmap(), index, list.filterIndexed { at, _ -> at != index })
        }
    }

    /* The list changed, whatever changed it: said once, and drawn. */
    fun changed() {
        status = null
        failure = null
        render()
    }

    /* The checkbox: nothing on screen changes with it. */
    fun remove(details: Boolean) {
        if (phase != Phase.Editing || busy || marking?.remove(details) != true) return
        status = null
        failure = null
    }

    /* An edit holds no more: said, and nothing drawn. */
    fun tooMany() {
        failure = ImageEditing.TOO_MANY
        marking?.clearFull()
    }

    fun crop(on: Boolean) {
        marking?.choose(null)
        crop = if (on) ImageCropping(size.width, size.height) else null
    }

    /* One more operation, refused (dropped) when the core would refuse the list with it. */
    fun add(op: ImageEditOp) {
        if (phase == Phase.Editing && !busy) marking?.add(op)
    }

    fun undo() {
        if (!saving) marking?.undo()
    }

    fun redo() {
        if (!saving) marking?.redo()
    }

    fun applyCrop() {
        val operation = crop?.operation
        crop = null
        operation?.let(::add)
    }

    fun resize(width: Int, height: Int) {
        resizeDraft = null
        if (width == size.width && height == size.height) return
        add(ImageEditOp.Resize(width.toUInt(), height.toUInt()))
    }

    /*
     * Close, Back: what it does now (ImageClose). A save still asking who can open the file is let go of first, whatever is
     * answered then: nothing lands behind "Discard your changes?".
     */
    fun requestClose(): com.hushos.app.data.editor.CloseStep {
        letGo()
        return com.hushos.app.data.editor.ImageClose.step(saving, edited, purgeLeft)
    }

    /* The person read that earlier versions are still there. */
    fun acknowledged() {
        purgeLeft = false
        // A lock that waited for this goes on.
        com.hushos.app.data.account.AppLock.putAwayAgain(context)
    }

    private fun letGo() {
        if (!deciding) return
        asking?.cancel()
        deciding = false
        marking?.release()
    }

    /* Close while saving: wait for the save to settle. One that waits for room may take hours: it is given up, and the changes are asked about. */
    fun closeWhenSaved() {
        if (!saving) return
        closing = true
        if (makingRoom) room.end()
    }

    fun closeHandled() {
        closeAfter = null
    }

    /*
     * Whether the changes and the picture they are made on are on the disk, sealed: the app is about to lock, and nothing can be sealed
     * after. Where they aren't yet, they are written off the main thread, and the lock is asked for again once they are. HushOS stays
     * covered and keeps them while a save is on its way, and where the file may not open again to give them back. A save that waits
     * for room is given up for it: that may take hours.
     */
    fun keepNow(): Boolean {
        if (makingRoom) room.end()
        if (busy || puttingAway) return false
        // An earlier version left by Replace and delete is read before anything goes.
        if (purgeLeft) return false
        val now = marking?.edit
        if (phase != Phase.Editing || now == null) return true
        if (!edited) {
            // Undone: what an earlier lock put away goes first, or it would come back.
            if (putAway != null) dropKept()
            return !puttingAway
        }
        if (toMine) return false
        if (now == putAway) return true
        val vault = session.take()?.owner ?: return true
        val file = target
        val bytes = bytes ?: return false
        val work = startedFrom?.let { record.kept(now, it, pictureFrom, destination, photo, apart) } ?: return false
        puttingAway = true
        inOrder {
            val written = try { withContext(Dispatchers.IO) { keep(vault, work, bytes, file) } } finally { puttingAway = false }
            if (!written) return@inOrder
            putAway = now
            com.hushos.app.data.account.AppLock.putAwayAgain(context)
        }
        return false
    }

    /* What a lock put away of it goes: saved, given up, or undone. Only what this session made or took back: one not read yet stays, unless its family is `gone`. */
    fun dropKept(gone: Boolean = false) {
        if (!gone && putAway == null && !puttingAway) return
        val vault = session.take()?.owner ?: return
        val file = target
        puttingAway = true
        inOrder {
            val removed = try { withContext(Dispatchers.IO) { vault.removePicture(drafts, file) } } finally { puttingAway = false }
            // Still there, it is still this editor's, and the next lock asks again.
            if (!removed) return@inOrder
            putAway = null
            com.hushos.app.data.account.AppLock.putAwayAgain(context)
        }
    }

    /*
     * The picture a draft is being written from, and whether the editor is done with it meanwhile: whoever is last blanks it. Blanked
     * under the writer, the draft would hold a picture that never opens again.
     */
    private val turn = Any()
    private var sealing: ByteArray? = null
    private var doneWith = false

    private fun letGoOfBytes() {
        val old = bytes ?: return
        bytes = null
        synchronized(turn) { if (sealing === old) doneWith = true else old.fill(0) }
    }

    private fun keep(vault: Vault, work: PictureWork, picture: ByteArray, file: Opened): Boolean {
        synchronized(turn) {
            if (bytes !== picture) return false
            sealing = picture
            doneWith = false
        }
        try {
            return vault.keepPicture(drafts, work, picture, file, asked)
        } finally {
            synchronized(turn) {
                sealing = null
                if (doneWith) picture.fill(0)
            }
        }
    }

    private fun inOrder(work: suspend () -> Unit) = lane.turn(scope, work)

    private fun settledSave(landed: Boolean) {
        saving = false
        // Still held while someone else's version is chosen over: the choices are about this very edit.
        if (stale == null) marking?.release()
        if (closing) {
            closing = false
            closeAfter = landed || room.ended
        }
        // A lock that waited for this goes on.
        com.hushos.app.data.account.AppLock.putAwayAgain(context)
    }

    fun save() {
        if (!edited || marking?.list?.held != null) return
        if (!toMine && !saves(target)()) { failure = null; return }
        decide(mine = toMine)
    }

    /*
     * How the edit (`again`: the one a stale save was of) is saved (ImageEditing.mode): the only way from an edit to a save or its question. Where the edit takes
     * something away, the server is asked first, every time: who can open the file this save writes (the one opened, or a
     * copy made since; `sharing`) and which versions it has now. The edit is held meanwhile, and what can't be told is taken
     * for a shared file, and for a version that shows everything. `onTopOf`: Save on top's version. `mine`: into the person's own
     * files, a new file always, so nothing is asked and its name says what a question would be about.
     */
    private fun decide(again: PictureEdit? = null, onTopOf: String? = null, mine: Boolean = false) {
        if (phase != Phase.Editing || busy) return
        val apart = apart || mine
        val marking = marking ?: return
        val token = session.take() ?: return
        // What was typed or dragged is in it, and from here nothing changes it: the question and the save are about this very edit.
        val edit = again ?: marking.hold()
        val most = ImageEditing.mode(apart, edit, record, listOf(ImageEditing.Shown.UNREAD), shared = true)
        if (most == ImageEditing.SaveMode.Version || most == ImageEditing.SaveMode.NewFile(EditedMark.NONE)) {
            ImageEditing.plan(most, null, false)?.let { perform(it, onTopOf, edit, mine) }
            return
        }
        deciding = true
        failure = null
        asking = scope.launch {
            val file = target
            val over = onTopOf ?: startedFrom
            suspend fun <T> now(otherwise: T, ask: suspend () -> T): T = try {
                ask()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                // A refusal of the session that asked: that session's alone to end (`refused`), never the one in use by now.
                if (session.live(token) && sessionRefused(error)) {
                    letGo()
                    throw CancellationException("The session ended")
                }
                otherwise
            }
            val who = now(ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER)) { sharing(token.owner, file) }
            // A new file leaves nothing behind it but the original it is beside, which its name speaks of.
            val listed = if (apart) null
                else now(null) { withContext(Dispatchers.IO) { token.owner.versionsNow(file) } }
            val versions = if (apart) listOfNotNull(over) else listed?.versions?.map { it.id }
            // Replace and delete only where every version is this person's to delete; without an answer, never.
            val mayReplace = ImageClean.mayReplaceOriginal(listed)
            // Let go of meanwhile, whether or not `sharing` noticed: its answer does nothing.
            ensureActive()
            if (!session.live(token)) return@launch
            deciding = false
            when (val mode = ImageEditing.mode(apart, edit, record, record.behind(versions, over), who.shared)) {
                // Held until answered: nothing changes the edit under the question.
                is ImageEditing.SaveMode.Ask -> question = Question(mode, who.copy(purges = who.purges && mayReplace), edit, onTopOf, ChangesShown.of(listed))
                else -> {
                    marking.release()
                    ImageEditing.plan(mode, null, false)?.let { perform(it, onTopOf, edit, mine) }
                }
            }
            // A lock that waited for the answer goes on: only now, or it would close over a save that is about to begin.
            com.hushos.app.data.account.AppLock.putAwayAgain(context)
        }
    }

    /* The question's answer: a new file at once; Replace and delete asks for its confirmation first; Cancel saves nothing. */
    fun answer(answer: ImageEditing.Answer) {
        val asked = question ?: return
        question = null
        when (answer) {
            // Still held while its confirmation is open.
            ImageEditing.Answer.REPLACE -> if (asked.sharing.purges) confirming = asked else marking?.release()
            else -> {
                marking?.release()
                ImageEditing.plan(asked.mode, answer, false)?.let { perform(it, edit = asked.edit) }
            }
        }
    }

    /* Replace and delete, confirmed. */
    fun confirmReplace() {
        val asked = confirming ?: return
        confirming = null
        marking?.release()
        ImageEditing.plan(asked.mode, ImageEditing.Answer.REPLACE, true)?.let { perform(it, asked.onTopOf, asked.edit, changes = asked.changes) }
    }

    /*
     * After a stale save: on top of theirs (a plain version only, and only while nobody else can open the file, asked
     * again: it may have been shared while the choices were up), or as a new file beside it.
     */
    fun saveOnTop(current: String) {
        val was = stale ?: return
        stale = null
        if (was.plan == ImageEditing.Plan.Version) decide(was.edit, onTopOf = current) else marking?.release()
    }

    /* The stale choices put away: the edit is free again, and unsaved. */
    fun cancelStale() {
        stale = null
        marking?.release()
    }

    fun saveAsCopy() {
        val was = stale ?: return
        stale = null
        // Its name says what the person confirmed removing, whatever else the edit holds.
        val mark = when (val plan = was.plan) {
            is ImageEditing.Plan.NewFile -> plan.mark
            is ImageEditing.Plan.ReplaceAndPurge -> plan.mark
            ImageEditing.Plan.Version -> EditedMark.NONE
        }
        perform(ImageEditing.Plan.NewFile(mark), edit = was.edit, mine = toMine)
    }

    private class Result(val saved: ImageSaved, val name: String?, val made: Opened?)

    /* Put away without saving: the list is free again. */
    fun cancelConfirm() {
        confirming = null
        marking?.release()
    }

    /* `mine`: a new file goes to the person's own files, not beside this one. Settled by the button pressed, whatever is found out while it saves. */
    private fun perform(plan: ImageEditing.Plan, onTopOf: String? = null, edit: PictureEdit, mine: Boolean = false, changes: ChangesShown? = null) {
        if (phase != Phase.Editing || busy) return
        val token = session.take() ?: return
        // Whatever was asked and confirmed before: no save starts without it but one into the person's own files.
        val confirmed = if (mine) ({ true }) else saves(target)
        if (!confirmed()) {
            failure = null
            marking?.release()
            return
        }
        val vault = token.owner
        val source = bytes ?: return
        val kind = kind ?: return
        val file = target
        val from = onTopOf ?: startedFrom
        val (using, send) = saveSession.save(from, System.currentTimeMillis())
        val (deviceMemory, heap) = memory
        val signedBy = this.source
        val photo = this.photo
        val unknown = contentUnknown
        saving = true
        // The list this save has been given: nothing changes it until it settles.
        marking?.hold()
        failure = null
        status = EditorWords.SAVING
        val waits = waits()
        saveJob?.cancel()
        saveJob = scope.launch {
            var gone = false
            var into: Opened? = null
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val refusal = AtomicReference<ImageRender.Refused?>(null)
                    val lease = ImagesPdf.Lease()
                    try {
                        // Rendered at full resolution in a tool run of its own: one at a time, the budget charged until saved.
                        val rendered = try {
                            ToolRuns.shared.run("Saving ${file.name}") { control ->
                                try {
                                    ImageRender.render(source, edit, ImageEditing.maxPixels(deviceMemory), heap / 6) { control.progress() }.also {
                                        lease.take(it.bytes.size.toULong(), ToolRuns.budget.produce(it.bytes.size.toULong(), control))
                                    }
                                } catch (refused: ImageRender.Refused) {
                                    refusal.set(refused)
                                    throw refused
                                }
                            }
                        } catch (error: ToolFailed) {
                            throw refusal.get() ?: error
                        }
                        val stillOn = { session.live(token) }
                        val writer = writer(vault, waits)
                        val found = if (mine && plan is ImageEditing.Plan.NewFile) writer.myFiles().also { into = it } to null
                            else writer.editTargetIfThere(file, destination).also { gone = it == null }
                        val (folder, listed) = found ?: return@runCatching Result(ImageSaved(TextSaved.Stale(null)), null, null)
                        val start = TextSave.runs(writer, SaveRunJournal.of(context))
                        val mime = ImageEditing.mime(kind)
                        when (plan) {
                            ImageEditing.Plan.Version ->
                                Result(ImageSaved(if (listed == null) TextSaved.Stale(null)
                                    else ImageSave.version(rendered.bytes, rendered.thumbnail, mime, listed, folder, from, start, stillOn, session = send, confirmed = confirmed)), null, null)
                            is ImageEditing.Plan.NewFile -> {
                                // Signed as the row read and the row its name comes from (a renamed row a save adopted).
                                val (name, namer) = ImageEditing.copyName(signedBy, file, kind, plan.mark, photo)
                                val made = ImageSave.newFile(rendered.bytes, rendered.thumbnail, name, mime, folder,
                                    writer.copySources(signedBy, named = namer, contentKnown = !unknown), start, stillOn, confirmed = confirmed)
                                // In full, as the row opened is: the next new file may be signed as this one.
                                Result(ImageSaved(TextSaved.Saved(made.file, made.versionId)), made.file.name, listOf(made.file).whole().single())
                            }
                            is ImageEditing.Plan.ReplaceAndPurge -> {
                                if (listed == null) Result(ImageSaved(TextSaved.Stale(null)), null, null)
                                else Result(ImageSave.replaceAndPurge(rendered.bytes, rendered.thumbnail, mime, listed, folder, from, start,
                                    VaultHistory(vault, listed), changes, stillOn, session = send, confirmed = confirmed), null, null)
                            }
                        }
                    } finally {
                        // Its room in the budget goes back once the save has it, or it ended without it.
                        lease.release()
                    }
                }
            }
            if (sessionRefused(result.exceptionOrNull())) {
                settledSave(false)
                return@launch
            }
            if (!session.live(token)) return@launch
            if (gone) folderGone = true
            result.onSuccess { done ->
                when (val saved = done.saved.saved) {
                    is TextSaved.Stale -> {
                        status = null
                        stale = Stale(saved.currentVersionId, plan, edit)
                    }
                    is TextSaved.Saved -> {
                        // A new file is the session's only where the editor can write to it from here on (in its folder);
                        // one that landed elsewhere, or can't be told, stays unsaved here, so the next save asks again
                        // rather than writing over the original.
                        val place = into?.let(TextEditing.Destination::into) ?: destination
                        val located = done.made?.let { place?.holds(it) == true }
                        if (located != false) dropKept()
                        if (done.made != null && located == true) {
                            // Its place, its right to write and its file move on together.
                            destination = place
                            folderGone = false
                            unchangeable = null
                            this@ImageEdit.source = TextEditing.signedAs(signedBy, done.made, saved.versionId, place).also { if (it.id == done.made.id) pictureFrom = saved.versionId }
                            target = done.made
                            startedFrom = saved.versionId
                            saveSession = SaveSession()
                            apart = false
                        } else if (done.made == null && destination?.holds(saved.item) == true) {
                            target = saved.item
                            startedFrom = saved.versionId
                            saveSession = using.saved(saved.versionId, System.currentTimeMillis())
                        }
                        if (TextEditing.speaksFor(saved.item, saved.versionId, destination)) marked = saved.item
                        record = record.after(edit, saved.versionId, newFile = done.made != null, counts = located != false)
                        status = ImageSave.status(done.saved, done.name)
                        // Saved, but earlier versions left: said in an alert the person dismisses, and asked before a close.
                        if (done.saved.purged != null && done.saved.purged != HistoryPurge.DELETED) {
                            purgeWords = ImageEditing.saved(done.saved.purged)
                            purgeLeft = true
                        }
                        saved(saved.item.node.parentId)
                    }
                }
            }.onFailure { error ->
                status = null
                failure = if (confirmed() && !waits.ended) failureWords(error) else null
            }
            settledSave(result.getOrNull()?.saved?.saved is TextSaved.Saved)
        }
    }

    private fun failureWords(error: Throwable): String = when {
        error is ImageRender.Refused && (error.code == "too-many-pixels" || error.code == "too-large-here") -> ImageEditing.TOO_LARGE
        else -> EditorWords.saveFailure(error)
    }

    /* Their version, read in place of this edit (after the person confirmed). */
    fun openTheirs() {
        session.reopened()
        givenUp = true
        stale = null
        status = null
        failure = null
        load(target)
    }

    /* Closed, signed out or another session: the image goes with it, and nothing more lands here. */
    fun end() {
        session.close()
        work?.cancel()
        renderJob?.cancel()
        saveJob?.cancel()
        letGo()
        reading?.cancel()
        letGoOfBytes()
        screenBase = null
        shown = null
        layerJob?.cancel()
        layers = null
        // What was drawn and typed on it goes with the image.
        marking = null
        record = ImageEditing.SaveRecord(1, 1, null, hasLocation = false)
        purgeLeft = false
        resizeDraft = null
        phase = Phase.Loading
    }
}

/*
 * The editor's screen: the image upright, fitted to the screen, the tools under it (Material 3's own controls), Save, Undo,
 * Redo and the overflow (More) in the bar. Back and Close with changes ask first.
 */
@Composable
fun ImageEditorScreen(edit: ImageEdit, close: () -> Unit, checkAgain: () -> Unit = {}, marks: @Composable (Opened) -> Unit = {}) {
    val alpine = Alpine.colors
    var leaving by remember { mutableStateOf(false) }
    var confirmTheirs by remember { mutableStateOf(false) }
    // A close asked for while the earlier versions a Replace and delete left are still unacknowledged: after the OK.
    var closeOnAcknowledge by remember { mutableStateOf(false) }
    fun closeBy(step: com.hushos.app.data.editor.CloseStep) = when (step) {
        com.hushos.app.data.editor.CloseStep.WAIT -> edit.closeWhenSaved()
        com.hushos.app.data.editor.CloseStep.ACKNOWLEDGE -> closeOnAcknowledge = true
        com.hushos.app.data.editor.CloseStep.ASK -> leaving = true
        com.hushos.app.data.editor.CloseStep.CLOSE -> close()
        com.hushos.app.data.editor.CloseStep.STAY -> {}
    }
    val tryClose = { closeBy(edit.requestClose()) }
    // Back finishes a text, then lets go of the mark or the tool; only then does it close.
    val back = {
        val marking = edit.marking
        when {
            marking?.typing != null -> marking.finishTyping()
            marking?.selected != null || marking?.tool != null -> marking.choose(null)
            else -> tryClose()
        }
    }
    LaunchedEffect(edit.closeAfter) {
        val landed = edit.closeAfter ?: return@LaunchedEffect
        edit.closeHandled()
        closeBy(com.hushos.app.data.editor.ImageClose.step(saving = false, edited = edit.edited, unacknowledged = edit.purgeLeft, landed = landed))
    }
    // Every change is drawn again, whichever way it came: a finger, a menu, Undo, TalkBack.
    edit.marking?.let { marking ->
        LaunchedEffect(marking) { snapshotFlow { marking.list.operations }.drop(1).collect { edit.changed() } }
        LaunchedEffect(marking) { snapshotFlow { marking.selected }.collect { edit.layer() } }
        LaunchedEffect(marking) { snapshotFlow { marking.full }.collect { if (it) edit.tooMany() } }
    }
    // Room for every tool in the row under the image; else the turns, the flips and Resize are in the menu.
    val wide = androidx.compose.ui.platform.LocalWindowInfo.current.containerDpSize.width >= 640.dp
    Dialog(onDismissRequest = back, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Scaffold(
            containerColor = alpine.ground,
            topBar = {
                Column {
                    DestinationBar(edit.target.name, onBack = tryClose) {
                        if (edit.phase == ImageEdit.Phase.Editing) {
                            val idle = !edit.busy && !edit.cropping
                            IconButton(enabled = idle && edit.canUndo, onClick = edit::undo) { Icon(Icons.AutoMirrored.Outlined.Undo, ImageEditorWords.UNDO) }
                            IconButton(enabled = idle && edit.canRedo, onClick = edit::redo) { Icon(Icons.AutoMirrored.Outlined.Redo, ImageEditorWords.REDO) }
                            if (edit.marking?.mark == null) More(edit, tools = !wide && !edit.cropping)
                            if (edit.busy) CircularProgressIndicator(Modifier.padding(horizontal = AlpineSpace.S4).size(22.dp), color = alpine.primary, strokeWidth = 2.5.dp)
                            // Return is a line break: Done is how a text is finished, Save again once it is.
                            else if (edit.marking?.typing != null) TextButton(onClick = { edit.marking?.finishTyping() }) { Text(ImageEditorWords.DONE) }
                            else TextButton(enabled = edit.edited && !edit.cropping && edit.savable, onClick = edit::save) { Text(if (edit.toMine) EditorWords.TO_MINE else EditorWords.SAVE) }
                        }
                    }
                    marks(edit.marked)
                }
            },
            bottomBar = { if (edit.phase == ImageEdit.Phase.Editing) Tools(edit, wide, checkAgain) },
        ) { padding ->
            Column(Modifier.fillMaxSize().padding(padding)) {
                when (val phase = edit.phase) {
                    ImageEdit.Phase.Loading -> Column(Modifier.fillMaxWidth().padding(top = 48.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        CircularProgressIndicator(color = alpine.primary)
                    }
                    is ImageEdit.Phase.Failed -> EmptyState(phase.words, modifier = Modifier.padding(top = 96.dp)) {
                        if (phase.retry) Button(onClick = { edit.load() }) { Text(EditorWords.TRY_AGAIN) }
                    }
                    ImageEdit.Phase.Editing -> edit.crop?.let { CropStage(it, edit.shown, edit.target.name, Modifier.weight(1f).fillMaxWidth()) } ?: ImageStage(edit, Modifier.weight(1f).fillMaxWidth())
                }
            }
        }
        edit.question?.let { asked ->
            AlertDialog(
                onDismissRequest = { edit.answer(ImageEditing.Answer.CANCEL) },
                title = { Text(ImageEditing.title(asked.mode.mark)) },
                text = { Text(ImageEditing.text(asked.mode.mark)) },
                // Three answers, stacked: the new file first (the default), then the one that deletes, then Cancel.
                confirmButton = {
                    Column(horizontalAlignment = Alignment.End) {
                        TextButton(onClick = { edit.answer(ImageEditing.Answer.NEW_FILE) }) { Text(ImageEditing.SAVE_NEW_FILE) }
                        if (asked.sharing.purges) TextButton(onClick = { edit.answer(ImageEditing.Answer.REPLACE) }) { Text(ImageEditing.REPLACE, color = alpine.danger) }
                        TextButton(onClick = { edit.answer(ImageEditing.Answer.CANCEL) }) { Text(EditorWords.CANCEL) }
                    }
                },
            )
        }
        edit.confirming?.let { asked ->
            val who = asked.sharing.who?.takeIf { asked.sharing.shared }
            AlertDialog(
                onDismissRequest = edit::cancelConfirm,
                title = { Text(ImageEditing.CONFIRM_TITLE) },
                text = { Text(ImageEditing.confirmText(asked.mode.mark) + (who?.let { " " + ImageEditing.alreadyOpened(it) } ?: "")) },
                confirmButton = { TextButton(onClick = edit::confirmReplace) { Text(ImageEditing.REPLACE_CONFIRM, color = alpine.danger) } },
                dismissButton = { TextButton(onClick = edit::cancelConfirm) { Text(EditorWords.CANCEL) } },
            )
        }
        edit.stale?.let { stale ->
            if (!confirmTheirs) Sheet(onDismissRequest = edit::cancelStale) {
                Column(Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2)) {
                    Text(if (stale.currentVersionId == null) EditorWords.GONE_TITLE else EditorWords.STALE_TITLE, style = MaterialTheme.typography.titleLarge, color = alpine.ink)
                    Text(if (stale.currentVersionId == null) EditorWords.GONE_TEXT else EditorWords.STALE_TEXT, style = MaterialTheme.typography.bodyMedium,
                        color = alpine.inkMuted, modifier = Modifier.padding(top = AlpineSpace.S2, bottom = AlpineSpace.S2))
                }
                // On top of theirs only for a plain version: a replacement's deletion was confirmed against the file as it was.
                if (stale.plan == ImageEditing.Plan.Version && !edit.toMine) stale.currentVersionId?.let { current ->
                    SheetRow(EditorWords.ON_TOP, Icons.Outlined.Save, action = true) { edit.saveOnTop(current) }
                }
                SheetRow(if (edit.toMine) EditorWords.TO_MINE else EditorWords.COPY, Icons.Outlined.ContentCopy) { edit.saveAsCopy() }
                if (stale.currentVersionId != null) SheetRow(EditorWords.THEIRS, Icons.Outlined.History, danger = true) { confirmTheirs = true }
                Spacer(Modifier.height(AlpineSpace.S4))
            }
        }
        if (confirmTheirs) AlertDialog(
            onDismissRequest = { confirmTheirs = false },
            title = { Text(EditorWords.DISCARD_TITLE) },
            text = { Text(EditorWords.THEIRS_TEXT) },
            confirmButton = { TextButton(onClick = { confirmTheirs = false; edit.openTheirs() }) { Text(EditorWords.DISCARD, color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { confirmTheirs = false }) { Text(EditorWords.CANCEL) } },
        )
        if (edit.resizing) ResizeDialog(edit)
        // Saved, but earlier versions are still in the file's history: the person says they've seen it before anything else.
        if (edit.purgeLeft) AlertDialog(
            onDismissRequest = {},
            text = { Text(edit.purgeWords) },
            confirmButton = {
                TextButton(onClick = {
                    edit.acknowledged()
                    if (closeOnAcknowledge) {
                        closeOnAcknowledge = false
                        closeBy(com.hushos.app.data.editor.ImageClose.step(edit.saving, edit.edited, unacknowledged = false))
                    }
                }) { Text(ImageEditorWords.OK) }
            },
            properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false),
        )
        if (leaving) AlertDialog(
            onDismissRequest = { leaving = false },
            title = { Text(EditorWords.DISCARD_TITLE) },
            text = { Text(EditorWords.leaveText(edit.target.name)) },
            confirmButton = { TextButton(onClick = { leaving = false; close() }) { Text(EditorWords.DISCARD, color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { leaving = false }) { Text(EditorWords.KEEP_EDITING) } },
        )
    }
}

/*
 * The editor's overflow, beside Save: Remove location and camera details, its check the one place that shows it is on, and, for
 * a HEIC or a motion photo, what Save makes, which the line after the save says again by name. Where the row under the image has
 * no room for them (`tools`), the turns, the flips and Resize come first. One menu at a time: a selected mark's own (MarkBar) takes its place.
 */
@Composable
private fun More(edit: ImageEdit, tools: Boolean) {
    val alpine = Alpine.colors
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(enabled = !edit.busy, onClick = { open = true }) { Icon(Icons.Outlined.MoreVert, ImageEditorWords.MORE) }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
            if (tools) {
                for ((icon, label, act) in shapes(edit))
                    DropdownMenuItem({ Text(label, style = MaterialTheme.typography.bodyLarge) }, { open = false; act() }, enabled = !edit.busy,
                        leadingIcon = { Icon(icon, null, turned(label)) })
                HorizontalDivider()
            }
            edit.apartNote?.let { note ->
                Text(note, Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2),
                    style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
            }
            DropdownMenuItem(
                text = { Text(ImageEditing.REMOVE_DETAILS, style = MaterialTheme.typography.bodyLarge) },
                leadingIcon = { Icon(Icons.Outlined.LocationOff, null) },
                trailingIcon = if (edit.removeDetails) {
                    { Icon(Icons.Outlined.Check, null) }
                } else null,
                modifier = Modifier.semantics {
                    role = Role.Checkbox
                    toggleableState = ToggleableState(edit.removeDetails)
                },
                enabled = !edit.busy,
                onClick = { edit.remove(!edit.removeDetails) },
            )
        }
    }
}

/*
 * The one row under the image: the tools, or in their place what the selected mark or the chosen tool looks like, or the crop's
 * ratios. The same height whatever is said or picked, so the image never moves under a finger; on a phone on its side there is
 * one line over it, so the image keeps its room.
 */
@Composable
private fun Tools(edit: ImageEdit, wide: Boolean, checkAgain: () -> Unit) {
    val alpine = Alpine.colors
    Box(Modifier.fillMaxWidth().background(alpine.surface).windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout).let { if (edit.cropping) it.union(WindowInsets.ime) else it }.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom))) {
        val low = androidx.compose.ui.platform.LocalWindowInfo.current.containerDpSize.height < 480.dp
        Column {
            val said = if (edit.makingRoom) com.hushos.app.data.transfers.MakingRoom.WORDS else edit.failure ?: edit.status ?: edit.unchangeable
            if (edit.saysUnsure) AccessUnsure(checkAgain)
            else if (!low || said != null) Note(said ?: "", failed = edit.failure != null)
            Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
                val marking = edit.marking
                when {
                    edit.crop != null -> edit.crop?.let { CropBar(it, cancel = { edit.crop(false) }, apply = edit::applyCrop) }
                    marking?.settings != null -> MarkBar(marking, edit.unit, enabled = !edit.busy)
                    else -> AllTools(edit, wide)
                }
            }
        }
    }
}

/* The turns, the flips and Resize, in the row or in the menu (More). */
private fun shapes(edit: ImageEdit) = listOf<Triple<ImageVector, String, () -> Unit>>(
    Triple(Icons.AutoMirrored.Outlined.RotateLeft, ImageEditorWords.ROTATE_LEFT) { edit.add(ImageEditOp.Rotate(3u)) },
    Triple(Icons.AutoMirrored.Outlined.RotateRight, ImageEditorWords.ROTATE_RIGHT) { edit.add(ImageEditOp.Rotate(1u)) },
    Triple(Icons.Outlined.Flip, ImageEditorWords.FLIP_HORIZONTAL) { edit.add(ImageEditOp.Flip(true)) },
    Triple(Icons.Outlined.Flip, ImageEditorWords.FLIP_VERTICAL) { edit.add(ImageEditOp.Flip(false)) },
    Triple(Icons.Outlined.PhotoSizeSelectLarge, ImageEditorWords.RESIZE) { edit.openResize() },
)

private fun turned(label: String) = if (label == ImageEditorWords.FLIP_VERTICAL) Modifier.rotate(90f) else Modifier

/* Every tool as an icon, where there is room for all. */
@Composable
private fun androidx.compose.foundation.layout.RowScope.AllTools(edit: ImageEdit, wide: Boolean) {
    val idle = !edit.busy
    BarIcon(Icons.Outlined.Crop, ImageEditorWords.CROP, idle) { edit.crop(true) }
    if (wide) for ((icon, label, act) in shapes(edit)) BarIcon(label, idle, act) { Icon(icon, label, turned(label)) }
    Spacer(Modifier.weight(1f))
    for ((icon, label, tool) in listOf(
        Triple(Icons.Filled.Rectangle, ImageEditorWords.REDACT, ImageMarking.Tool.REDACT),
        Triple(Icons.Outlined.NorthEast, ImageEditorWords.ARROW, ImageMarking.Tool.ARROW),
        Triple(Icons.Outlined.CropSquare, ImageEditorWords.BOX, ImageMarking.Tool.BOX),
        Triple(Icons.Outlined.BorderColor, ImageEditorWords.HIGHLIGHTER, ImageMarking.Tool.HIGHLIGHTER),
        Triple(Icons.Outlined.TextFields, ImageEditorWords.TEXT, ImageMarking.Tool.TEXT),
    )) BarIcon(icon, label, idle) { edit.marking?.choose(tool) }
}

@Composable
private fun Note(text: String, failed: Boolean = false) {
    val alpine = Alpine.colors
    Text(text, style = MaterialTheme.typography.bodySmall, color = if (failed) alpine.danger else alpine.inkMuted,
        modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1))
}

/* Width and height in pixels, proportions kept, never larger than the image is now. */
@Composable
private fun ResizeDialog(edit: ImageEdit) {
    val (w, h) = edit.size.width to edit.size.height
    val (width, height) = edit.resizeDraft ?: return
    val wanted = width.toIntOrNull()
    val tall = height.toIntOrNull()
    val fits = wanted != null && tall != null && wanted in 1..w && tall in 1..h
    AlertDialog(
        onDismissRequest = edit::cancelResize,
        title = { Text(ImageEditorWords.RESIZE) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                OutlinedTextField(width, { typed ->
                    val across = typed.filter(Char::isDigit).take(6)
                    edit.resizeDraft = across to (across.toIntOrNull()?.let { max(1, (it.toLong() * h / w.toDouble()).roundToInt()).toString() } ?: height)
                }, label = { Text(ImageEditorWords.WIDTH) }, singleLine = true, isError = !fits, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
                OutlinedTextField(height, { typed ->
                    val down = typed.filter(Char::isDigit).take(6)
                    edit.resizeDraft = (down.toIntOrNull()?.let { max(1, (it.toLong() * w / h.toDouble()).roundToInt()).toString() } ?: width) to down
                }, label = { Text(ImageEditorWords.HEIGHT) }, singleLine = true, isError = !fits, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
            }
        },
        confirmButton = { TextButton(enabled = fits && (wanted != w || tall != h), onClick = { edit.resize(wanted!!, tall!!) }) { Text(ImageEditorWords.RESIZE) } },
        dismissButton = { TextButton(onClick = edit::cancelResize) { Text(EditorWords.CANCEL) } },
    )
}
