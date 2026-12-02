package com.hushos.app.ui.viewers

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Redo
import androidx.compose.material.icons.automirrored.outlined.RotateLeft
import androidx.compose.material.icons.automirrored.outlined.RotateRight
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Crop
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CropSquare
import androidx.compose.material.icons.outlined.Flip
import androidx.compose.material.icons.outlined.Highlight
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.LocationOff
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.NorthEast
import androidx.compose.material.icons.outlined.PhotoSizeSelectLarge
import androidx.compose.material.icons.outlined.Rectangle
import androidx.compose.material.icons.outlined.Save
import androidx.compose.material.icons.outlined.TextFields
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalIconToggleButton
import androidx.compose.material3.FilterChip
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.editor.EditSession
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageRender
import com.hushos.app.data.editor.ImageSave
import com.hushos.app.data.editor.ImageSaved
import com.hushos.app.data.editor.ImageVersions
import com.hushos.app.data.editor.PictureEdit
import com.hushos.app.data.editor.SaveSession
import com.hushos.app.data.editor.TextEditing
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.editor.TextSaved
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.transfers.SaveRunJournal
import com.hushos.app.data.transfers.SaveRunStopped
import com.hushos.app.data.transfers.SaveRuns
import com.hushos.app.data.transfers.ToolFailed
import com.hushos.app.data.transfers.ToolRuns
import com.hushos.app.data.transfers.VaultSaveWriter
import com.hushos.app.data.transfers.toolReader
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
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
import com.hushos.core.EditColour
import com.hushos.core.EditPoint
import com.hushos.core.EditedMark
import com.hushos.core.ImageEditOp
import com.hushos.core.RunControl
import com.hushos.core.imageEditSize
import com.hushos.core.toolWatchdogMillis
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/* The image editor's words beyond the contract's (ImageEditing) and the text editor's (EditorWords). */
object ImageEditorWords {
    const val CROP = "Crop"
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
    const val ADD = "Add"
    const val OK = "OK"
    const val WIDTH = "Width"
    const val HEIGHT = "Height"
    const val FREE = "Free"
    const val SQUARE = "Square"
    fun colour(colour: EditColour) = when (colour) {
        EditColour.RED -> "Red"
        EditColour.YELLOW -> "Yellow"
        EditColour.BLUE -> "Blue"
        EditColour.BLACK -> "Black"
        EditColour.WHITE -> "White"
    }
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
 * (FolderCapabilities.change: a writable family folder too); the vault checks the family's write gate again before each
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
 * the view model, so a rotation keeps it; every path that ends a session ends this one (`end`). No drafts for images.
 */
class ImageEdit(val item: Opened, private val context: Context, private val scope: CoroutineScope, opening: Vault,
                current: () -> Vault?, private val sharing: suspend (Vault, Opened) -> ImageEditing.Sharing, private val saved: (parentId: String?) -> Unit,
                private val refused: (com.hushos.app.data.drive.Shared.Session?) -> Unit = {}) {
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

    enum class Tool { CROP, REDACT, ARROW, BOX, HIGHLIGHTER, TEXT }

    /* Someone else's version is current (null: the file is gone from its folder); `plan` the save it stopped, of `edit`. */
    data class Stale(val currentVersionId: String?, val plan: ImageEditing.Plan, val edit: PictureEdit)

    /* The save's question, and who could open the file then. */
    /* `edit`: what the question describes, rendered by the save it confirms, on top of `onTopOf` after a stale save. */
    data class Question(val mode: ImageEditing.SaveMode.Ask, val sharing: ImageEditing.Sharing, val edit: PictureEdit, val onTopOf: String? = null)

    var phase by mutableStateOf<Phase>(Phase.Loading); private set
    /* The file a save writes: the one opened, or the new file a save made. */
    var target by mutableStateOf(item); private set
    /* The row whose verdict the header shows: the one read, moved on only by a row listing the version a save published. */
    var marked by mutableStateOf(item); private set
    private val destination = TextEditing.Destination.of(item)
    private var startedFrom: String? = item.node.currentVersion?.id
    private var saveSession = SaveSession()
    /* The row the bytes were read from: a new file is signed as it is. */
    private var source: Opened = item

    /* The source's bytes, in memory only, for the whole session (a save renders from them); zeroed at the end. */
    @Volatile private var bytes: ByteArray? = null
    /* The source's kind, and the kind the file being written is in (a HEIC's new JPEG is JPEG from then on). */
    var kind by mutableStateOf<ImageEditing.Kind?>(null); private set
    var writing by mutableStateOf<ImageEditing.Kind?>(null); private set
    /* The file being written has a video beside its picture, which a save without its details would lose: a new file never has (ImageClean). */
    var motion by mutableStateOf(false); private set
    /* The source's upright size at full resolution. */
    private var fullWidth = 0
    private var fullHeight = 0
    /* The screen's copy of the source, upright, never drawn on (each rendering draws on a copy). */
    @Volatile private var screenBase: Bitmap? = null

    /* The operations, Undo and Redo, the checkbox, and the edit a save's question holds (ImageEditing's EditList). */
    private var history by mutableStateOf(com.hushos.app.data.editor.EditList())
    val operations: List<ImageEditOp> get() = history.operations
    /*
     * What this session saved (ImageEditing.SaveRecord): the edit as last saved, so Save sends nothing and Close asks
     * nothing while it is unchanged, and the versions it knows, so a save asks only about what another may still show.
     */
    private var record by mutableStateOf(ImageEditing.SaveRecord(null, hasLocation = false))
    val edited: Boolean get() = history.edit != record.edit
    /* Remove location and camera details: off each time the editor opens, a change to save of its own. */
    val removeDetails: Boolean get() = history.removeDetails
    val canUndo: Boolean get() = history.canUndo
    val canRedo: Boolean get() = history.canRedo

    /* The image as edited so far, for the screen, and its pixels per full-resolution pixel. */
    var shown by mutableStateOf<ImageBitmap?>(null); private set
    var shownScale by mutableStateOf(ImageRender.Scale.FULL); private set
    /* The size the operations leave the image at, at full resolution. */
    var size by mutableStateOf(IntSize(0, 0)); private set

    var tool by mutableStateOf<Tool?>(null)
    var colour by mutableStateOf(EditColour.RED)
    var redactColour by mutableStateOf(EditColour.BLACK)
    /* The size a stroke or a text is drawn at, set from the image's shorter side when the tool is picked. */
    var strokeWidth = 2u; private set
    var textSize = 16u; private set
    /* The crop box at full resolution (left, top, right, bottom), and its ratio (null: free). */
    var cropBox by mutableStateOf<List<Float>?>(null)
    var cropRatio by mutableStateOf<Pair<Int, Int>?>(null); private set
    /*
     * Where a text goes (full resolution), while its field is open, and what has been typed in it so far; the Resize
     * dialog's width and height as typed. In this object (session memory, held by the view model), so a rotation or an
     * unfold reopens either dialog as it was; never in the saved-state bundle, where annotation text would be written
     * out in plaintext.
     */
    var textAt by mutableStateOf<EditPoint?>(null)
        private set
    var textDraft by mutableStateOf("")
    var resizeDraft by mutableStateOf<Pair<String, String>?>(null)
    val resizing: Boolean get() = resizeDraft != null

    /* A tap with the Text tool: a new field there, empty. */
    fun placeText(at: EditPoint) {
        textDraft = ""
        textAt = at
    }

    fun cancelText() {
        textAt = null
        textDraft = ""
    }

    fun openResize() {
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
    var stale by mutableStateOf<Stale?>(null)
    var question by mutableStateOf<Question?>(null); private set
    var confirming by mutableStateOf<Question?>(null); private set
    var closing by mutableStateOf(false); private set
    var closeAfter by mutableStateOf<Boolean?>(null); private set
    /* A Replace and delete saved but left earlier versions: shown until the person acknowledges it. */
    var purgeLeft by mutableStateOf(false)
    /* What the purge alert says: an earlier version left, or a server too old to delete under a version. */
    var purgeWords by mutableStateOf(ImageEditing.PURGE_LEFT)

    private var work: Job? = null
    private var reading: RunControl? = null
    private var renderJob: Job? = null
    private var saveJob: Job? = null
    private var asking: Job? = null

    private fun writer(vault: Vault) = VaultSaveWriter(vault, storage = { Auth.storage(context) })

    /* The device's memory and the app's heap: the decode cap, and how much of the heap a source and a result may take. */
    private val memory: Pair<Long, Long> by lazy {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val total = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        total to ((if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20)
    }

    private class Loaded(val file: Opened, val bytes: ByteArray, val kind: ImageEditing.Kind, val decoded: ImageRender.Decoded, val located: Boolean, val motion: Boolean)

    private class Refusal(val words: String, val retry: Boolean) : Exception(words)

    /* The file as the server lists it now, read afresh into memory: a save renders these bytes. */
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
            val opened = withContext(Dispatchers.IO) {
                runCatching {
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
                    // One frame is drawn and saved: an animated image would lose the rest, so it never opens for editing.
                    if (ImageEditing.animated(read)) throw Refusal(ImageEditing.ANIMATED, false)
                    val kind = ImageEditing.kind(read) ?: throw Refusal(ImageEditing.FAILED, false)
                    val decoded = try {
                        ImageRender.decode(read, ImageEditing.maxPixels(deviceMemory), ImageRender.SCREEN_LONGEST)
                    } catch (refused: ImageRender.Refused) {
                        throw Refusal(if (refused.code == "too-many-pixels") ImageEditing.TOO_LARGE else ImageEditing.FAILED, false)
                    }
                    Loaded(file, read, kind, decoded, ImageEditing.hasLocation(read), com.hushos.app.data.transfers.ImageClean.isMotionPhoto(read))
                }
            }
            if (sessionRefused(opened.exceptionOrNull())) return@launch
            if (!session.live(token)) {
                opened.getOrNull()?.bytes?.fill(0)
                return@launch
            }
            val loaded = opened.getOrElse { error ->
                phase = (error as? Refusal)?.let { Phase.Failed(it.words, it.retry) } ?: Phase.Failed(ImageEditing.FAILED, true)
                return@launch
            }
            bytes?.fill(0)
            bytes = loaded.bytes
            target = loaded.file
            marked = loaded.file
            source = loaded.file
            startedFrom = loaded.file.node.currentVersion?.id
            saveSession = SaveSession()
            kind = loaded.kind
            writing = loaded.kind
            motion = loaded.motion
            fullWidth = loaded.decoded.width
            fullHeight = loaded.decoded.height
            screenBase = loaded.decoded.bitmap
            history = com.hushos.app.data.editor.EditList()
            record = ImageEditing.SaveRecord(startedFrom, loaded.located)
            purgeLeft = false
            tool = null
            cropBox = null
            stale = null
            failure = null
            phase = Phase.Editing
            render()
        }
    }

    /* The screen's copy drawn again with the operations, off the main thread; a newer list replaces one still drawing. */
    private fun render() {
        val base = screenBase ?: return
        val list = operations
        size = imageEditSize(fullWidth.toUInt(), fullHeight.toUInt(), list)?.let { IntSize(it.width.toInt(), it.height.toInt()) }
            ?: IntSize(fullWidth, fullHeight)
        renderJob?.cancel()
        renderJob = scope.launch {
            val drawn = withContext(Dispatchers.Default) {
                val job = coroutineContext.job
                runCatching {
                    val copy = base.copy(base.config ?: Bitmap.Config.ARGB_8888, true)
                    val scale = ImageRender.Scale(base.width.toDouble() / fullWidth, base.height.toDouble() / fullHeight)
                    ImageRender.apply(copy, list, scale) { if (!job.isActive) throw CancellationException() }
                }.getOrNull()
            } ?: return@launch
            if (operations !== list) return@launch
            shown = drawn.first.asImageBitmap()
            shownScale = drawn.second
        }
    }

    /* The image's shorter side as it is now, at full resolution: what default sizes are worked out from. */
    private val shorter: Int get() = min(size.width, size.height).coerceAtLeast(1)

    fun pick(next: Tool?) {
        tool = if (tool == next) null else next
        when (tool) {
            Tool.ARROW, Tool.BOX -> { strokeWidth = ImageEditing.stroke(shorter); colour = EditColour.RED }
            Tool.HIGHLIGHTER -> { strokeWidth = ImageEditing.highlighter(shorter); colour = EditColour.YELLOW }
            Tool.TEXT -> { textSize = ImageEditing.textSize(shorter); colour = EditColour.RED }
            Tool.REDACT -> redactColour = EditColour.BLACK
            Tool.CROP -> {
                cropRatio = null
                cropBox = listOf(0f, 0f, size.width.toFloat(), size.height.toFloat())
            }
            null -> {}
        }
        if (tool != Tool.CROP) cropBox = null
    }

    /* One more operation, refused (dropped) when the core would refuse the list with it. */
    fun add(op: ImageEditOp) {
        if (phase != Phase.Editing || saving) return
        // Refused while a question holds the list: the save it asks about renders the list it described.
        val next = history.add(op) ?: return
        if (imageEditSize(fullWidth.toUInt(), fullHeight.toUInt(), next.operations) == null) return
        history = next
        status = null
        failure = null
        render()
    }

    /* The checkbox: nothing on screen changes with it. */
    fun remove(details: Boolean) {
        if (phase != Phase.Editing || saving || motion) return
        history = history.remove(details) ?: return
        status = null
        failure = null
    }

    fun undo() {
        if (saving) return
        history = history.undo() ?: return
        status = null
        render()
    }

    fun redo() {
        if (saving) return
        history = history.redo() ?: return
        status = null
        render()
    }

    /* A crop ratio across by down in the image's current orientation: a portrait image's 4:3 box is 3 wide by 4 tall. */
    fun ratio(ratio: Pair<Int, Int>?) {
        cropRatio = ratio
        if (ratio == null) return
        val (w, h) = size.width.toFloat() to size.height.toFloat()
        val (a, b) = if (h > w) ratio.second to ratio.first else ratio
        val across = min(w, h * a / b)
        val down = across * b / a
        cropBox = listOf((w - across) / 2, (h - down) / 2, (w + across) / 2, (h + down) / 2)
    }

    fun applyCrop() {
        val box = cropBox ?: return
        val left = box[0].roundToInt().coerceIn(0, size.width - 1)
        val top = box[1].roundToInt().coerceIn(0, size.height - 1)
        val right = box[2].roundToInt().coerceIn(left + 1, size.width)
        // A ratio holds in whole pixels: the height from the width, so 4:3 is 4:3 and not a pixel off.
        val bottom = cropRatio?.let { ratio ->
            val (a, b) = if (size.height > size.width) ratio.second to ratio.first else ratio
            (top + ((right - left).toDouble() * b / a).roundToInt()).coerceIn(top + 1, size.height)
        } ?: box[3].roundToInt().coerceIn(top + 1, size.height)
        tool = null
        cropBox = null
        if (left == 0 && top == 0 && right == size.width && bottom == size.height) return
        add(ImageEditOp.Crop(left.toUInt(), top.toUInt(), (right - left).toUInt(), (bottom - top).toUInt()))
    }

    /* A redaction must lie inside the image: the dragged box is held to it (nothing when none is left). */
    fun redact(x1: Float, y1: Float, x2: Float, y2: Float) {
        val left = min(x1, x2).roundToInt().coerceIn(0, size.width)
        val top = min(y1, y2).roundToInt().coerceIn(0, size.height)
        val right = max(x1, x2).roundToInt().coerceIn(0, size.width)
        val bottom = max(y1, y2).roundToInt().coerceIn(0, size.height)
        if (right - left < 1 || bottom - top < 1) return
        add(ImageEditOp.Redact(left.toUInt(), top.toUInt(), (right - left).toUInt(), (bottom - top).toUInt(), redactColour))
    }

    fun box(x1: Float, y1: Float, x2: Float, y2: Float) {
        val left = min(x1, x2).roundToInt()
        val top = min(y1, y2).roundToInt()
        val width = (max(x1, x2).roundToInt() - left)
        val height = (max(y1, y2).roundToInt() - top)
        if (width < 1 || height < 1) return
        add(ImageEditOp.Box(left, top, width.toUInt(), height.toUInt(), colour, strokeWidth))
    }

    fun arrow(x1: Float, y1: Float, x2: Float, y2: Float) {
        if (abs(x2 - x1) < 1 && abs(y2 - y1) < 1) return
        add(ImageEditOp.Arrow(x1.roundToInt(), y1.roundToInt(), x2.roundToInt(), y2.roundToInt(), colour, strokeWidth))
    }

    fun highlight(points: List<EditPoint>) {
        if (points.isEmpty()) return
        add(ImageEditOp.Highlight(points.take(10_000), colour, strokeWidth))
    }

    fun text(words: String) {
        val at = textAt ?: return
        textAt = null
        textDraft = ""
        // One line, at most 500 characters (the core's limits).
        val line = words.replace('\n', ' ').trim().take(500)
        if (line.isEmpty()) return
        add(ImageEditOp.Text(at.x, at.y, line, colour, textSize))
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

    private fun letGo() {
        if (!deciding) return
        asking?.cancel()
        deciding = false
        history = history.release()
    }

    /* Close while saving: wait for the save to settle. */
    fun closeWhenSaved() {
        if (saving) closing = true
    }

    fun closeHandled() {
        closeAfter = null
    }

    private fun settledSave(landed: Boolean) {
        saving = false
        if (closing) {
            closing = false
            closeAfter = landed
        }
    }

    fun save() {
        if (edited && history.held == null) decide(history.edit)
    }

    /*
     * How `edit` is saved (ImageEditing.mode): the only way from an edit to a save or its question. Where the edit takes
     * something away, the server is asked first, every time: who can open the file this save writes (the one opened, or a
     * copy made since; `sharing`) and which versions it has now. The edit is held meanwhile, and what can't be told is taken
     * for a shared file, and for a version that shows everything. `onTopOf`: Save on top's version.
     */
    private fun decide(edit: PictureEdit, onTopOf: String? = null) {
        if (phase != Phase.Editing || busy) return
        val kind = writing ?: return
        val token = session.take() ?: return
        val most = ImageEditing.mode(kind, edit, ImageEditing.Shown.UNREAD, shared = true)
        if (most == ImageEditing.SaveMode.Version || most == ImageEditing.SaveMode.NewFile(EditedMark.NONE)) {
            ImageEditing.plan(most, null, false)?.let { perform(it, onTopOf, edit) }
            return
        }
        history = history.hold()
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
            // A HEIC's JPEG leaves nothing behind it but the HEIC, which its name speaks of.
            val versions = if (kind == ImageEditing.Kind.HEIC) listOfNotNull(over)
                else now(null) { withContext(Dispatchers.IO) { token.owner.api.versions(file.id, file.node.workspaceId) }.map { it.id } }
            // Let go of meanwhile, whether or not `sharing` noticed: its answer does nothing.
            ensureActive()
            if (!session.live(token)) return@launch
            deciding = false
            when (val mode = ImageEditing.mode(kind, edit, record.behind(versions, over), who.shared)) {
                // Held until answered: nothing changes the edit under the question.
                is ImageEditing.SaveMode.Ask -> question = Question(mode, who, edit, onTopOf)
                else -> {
                    history = history.release()
                    ImageEditing.plan(mode, null, false)?.let { perform(it, onTopOf, edit) }
                }
            }
        }
    }

    /* The question's answer: a new file at once; Replace and delete asks for its confirmation first; Cancel saves nothing. */
    fun answer(answer: ImageEditing.Answer) {
        val asked = question ?: return
        question = null
        when (answer) {
            // Still held while its confirmation is open.
            ImageEditing.Answer.REPLACE -> if (asked.sharing.purges) confirming = asked else history = history.release()
            else -> {
                history = history.release()
                ImageEditing.plan(asked.mode, answer, false)?.let { perform(it, edit = asked.edit) }
            }
        }
    }

    /* Replace and delete, confirmed. */
    fun confirmReplace() {
        val asked = confirming ?: return
        confirming = null
        history = history.release()
        ImageEditing.plan(asked.mode, ImageEditing.Answer.REPLACE, true)?.let { perform(it, asked.onTopOf, asked.edit) }
    }

    /*
     * After a stale save: on top of theirs (a plain version only, and only while nobody else can open the file, asked
     * again: it may have been shared while the choices were up), or as a new file beside it.
     */
    fun saveOnTop(current: String) {
        val was = stale ?: return
        stale = null
        if (was.plan == ImageEditing.Plan.Version) decide(was.edit, onTopOf = current)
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
        perform(ImageEditing.Plan.NewFile(mark), edit = was.edit)
    }

    private class Result(val saved: ImageSaved, val name: String?, val made: Opened?)

    /* Put away without saving: the list is free again. */
    fun cancelConfirm() {
        confirming = null
        history = history.release()
    }

    private fun perform(plan: ImageEditing.Plan, onTopOf: String? = null, edit: PictureEdit = history.edit) {
        if (phase != Phase.Editing || busy) return
        val token = session.take() ?: return
        val vault = token.owner
        val source = bytes ?: return
        val writing = writing ?: return
        val file = target
        val from = onTopOf ?: startedFrom
        val (using, send) = saveSession.save(from, System.currentTimeMillis())
        val (deviceMemory, heap) = memory
        val signedBy = this.source
        val motion = motion
        saving = true
        failure = null
        status = EditorWords.SAVING
        saveJob?.cancel()
        saveJob = scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val refusal = AtomicReference<ImageRender.Refused?>(null)
                    val lease = ImagesPdf.Lease()
                    try {
                        // Rendered at full resolution in a tool run of its own: one at a time, the budget charged until saved.
                        val rendered = try {
                            ToolRuns.shared.run("Saving ${file.name}") { control ->
                                try {
                                    ImageRender.render(source, edit, ImageEditing.maxPixels(deviceMemory), heap / 6, writing, motion) { control.progress() }.also {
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
                        val writer = writer(vault)
                        val (folder, listed) = writer.editTarget(file, destination)
                        val start = TextSave.runs(writer, SaveRunJournal.of(context))
                        val mime = ImageEditing.mime(writing)
                        when (plan) {
                            ImageEditing.Plan.Version ->
                                Result(ImageSaved(if (listed == null) TextSaved.Stale(null)
                                    else ImageSave.version(rendered.bytes, rendered.thumbnail, mime, listed, folder, from, start, stillOn, session = send)), null, null)
                            is ImageEditing.Plan.NewFile -> {
                                // Signed as the row read and the row its name comes from (a renamed row a save adopted).
                                val (name, namer) = ImageEditing.copyName(signedBy, file, kind ?: writing, plan.mark)
                                val made = ImageSave.newFile(rendered.bytes, rendered.thumbnail, name, mime, folder,
                                    writer.copySources(signedBy, named = namer), start, stillOn)
                                Result(ImageSaved(TextSaved.Saved(made.file, made.versionId)), made.file.name, made.file)
                            }
                            is ImageEditing.Plan.ReplaceAndPurge -> {
                                if (listed == null) Result(ImageSaved(TextSaved.Stale(null)), null, null)
                                else Result(ImageSave.replaceAndPurge(rendered.bytes, rendered.thumbnail, mime, listed, folder, from, start,
                                    versionsOf(vault, listed), stillOn, session = send), null, null)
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
                        val located = done.made?.let { destination?.holds(it) == true }
                        if (done.made != null && located == true) {
                            target = done.made
                            startedFrom = saved.versionId
                            saveSession = SaveSession()
                            this@ImageEdit.writing = if (writing == ImageEditing.Kind.HEIC) ImageEditing.Kind.JPEG else writing
                            this@ImageEdit.motion = false
                        } else if (done.made == null && destination?.holds(saved.item) == true) {
                            target = saved.item
                            startedFrom = saved.versionId
                            saveSession = using.saved(saved.versionId, System.currentTimeMillis())
                        }
                        if (TextEditing.speaksFor(saved.item, saved.versionId, destination)) marked = saved.item
                        record = record.after(edit, saved.versionId, newFile = done.made != null, counts = located != false)
                        status = ImageSave.status(done.saved, done.name)
                        // Saved, but earlier versions left: said in an alert the person dismisses, and asked before a close.
                        if (done.saved.purged != null && done.saved.purged != com.hushos.app.data.editor.Purged.ALL) {
                            purgeWords = if (done.saved.purged == com.hushos.app.data.editor.Purged.UNSUPPORTED) ImageEditing.PURGE_UNSUPPORTED
                                else ImageEditing.PURGE_LEFT
                            purgeLeft = true
                        }
                        saved(saved.item.node.parentId)
                    }
                }
            }.onFailure { error ->
                status = null
                failure = failureWords(error)
            }
            settledSave(result.getOrNull()?.saved?.saved is TextSaved.Saved)
        }
    }

    /* The file's versions and their deletion, as the versions screen does it. */
    private fun versionsOf(vault: Vault, file: Opened) = object : ImageVersions {
        override fun list() = vault.api.versions(file.id, file.node.workspaceId)
        override fun discard(versionId: String, whileCurrent: String?) {
            val version = list().firstOrNull { it.id == versionId } ?: return
            // Through the vault (its family write gate before each), only while the save's version is current.
            try {
                vault.discardVersion(file, version, whileCurrent)
            } catch (error: com.hushos.app.data.drive.ApiError) {
                if (error.status == 409 && error.code == "stale") throw com.hushos.app.data.editor.VersionMovedOn()
                throw error
            }
        }
    }

    private fun failureWords(error: Throwable): String = when {
        error is ImageRender.Refused && error.code == "motion" -> ImageEditing.MOTION_NOTE
        error is ImageRender.Refused && (error.code == "too-many-pixels" || error.code == "too-large-here") -> ImageEditing.TOO_LARGE
        else -> SaveRuns.reason(error) ?: EditorWords.SAVE_FAILED
    }

    /* Their version, read in place of this edit (after the person confirmed). */
    fun openTheirs() {
        session.reopened()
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
        bytes?.fill(0)
        bytes = null
        screenBase = null
        shown = null
        history = com.hushos.app.data.editor.EditList()
        record = ImageEditing.SaveRecord(null, hasLocation = false)
        purgeLeft = false
        // What was typed into a dialog goes with the image.
        textAt = null
        textDraft = ""
        resizeDraft = null
        phase = Phase.Loading
    }
}

/*
 * The editor's screen: the image upright, fitted to the screen, the tools under it (Material 3's own controls), Save, Undo,
 * Redo and the overflow (More) in the bar. Back and Close with changes ask first.
 */
@Composable
fun ImageEditorScreen(edit: ImageEdit, close: () -> Unit, marks: @Composable (Opened) -> Unit = {}) {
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
    LaunchedEffect(edit.closeAfter) {
        val landed = edit.closeAfter ?: return@LaunchedEffect
        edit.closeHandled()
        closeBy(com.hushos.app.data.editor.ImageClose.step(saving = false, edited = edit.edited, unacknowledged = edit.purgeLeft, landed = landed))
    }
    Dialog(onDismissRequest = tryClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Scaffold(
            containerColor = alpine.ground,
            topBar = {
                Column {
                    DestinationBar(edit.target.name, onBack = tryClose) {
                        if (edit.phase == ImageEdit.Phase.Editing) {
                            val idle = !edit.busy && edit.tool != ImageEdit.Tool.CROP
                            IconButton(enabled = idle && edit.canUndo, onClick = edit::undo) { Icon(Icons.AutoMirrored.Outlined.Undo, ImageEditorWords.UNDO) }
                            IconButton(enabled = idle && edit.canRedo, onClick = edit::redo) { Icon(Icons.AutoMirrored.Outlined.Redo, ImageEditorWords.REDO) }
                            More(edit)
                            if (edit.busy) CircularProgressIndicator(Modifier.padding(horizontal = AlpineSpace.S4).size(22.dp), color = alpine.primary, strokeWidth = 2.5.dp)
                            else TextButton(enabled = edit.edited && edit.tool != ImageEdit.Tool.CROP, onClick = edit::save) { Text(EditorWords.SAVE) }
                        }
                    }
                    marks(edit.marked)
                }
            },
            bottomBar = { if (edit.phase == ImageEdit.Phase.Editing) Tools(edit) },
        ) { padding ->
            Column(Modifier.fillMaxSize().padding(padding)) {
                when (val phase = edit.phase) {
                    ImageEdit.Phase.Loading -> Column(Modifier.fillMaxWidth().padding(top = 48.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        CircularProgressIndicator(color = alpine.primary)
                    }
                    is ImageEdit.Phase.Failed -> EmptyState(phase.words, modifier = Modifier.padding(top = 96.dp)) {
                        if (phase.retry) Button(onClick = { edit.load() }) { Text(EditorWords.TRY_AGAIN) }
                    }
                    ImageEdit.Phase.Editing -> Picture(edit, Modifier.weight(1f).fillMaxWidth())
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
            if (!confirmTheirs) Sheet(onDismissRequest = { edit.stale = null }) {
                Column(Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2)) {
                    Text(if (stale.currentVersionId == null) EditorWords.GONE_TITLE else EditorWords.STALE_TITLE, style = MaterialTheme.typography.titleLarge, color = alpine.ink)
                    Text(if (stale.currentVersionId == null) EditorWords.GONE_TEXT else EditorWords.STALE_TEXT, style = MaterialTheme.typography.bodyMedium,
                        color = alpine.inkMuted, modifier = Modifier.padding(top = AlpineSpace.S2, bottom = AlpineSpace.S2))
                }
                // On top of theirs only for a plain version: a replacement's deletion was confirmed against the file as it was.
                if (stale.plan == ImageEditing.Plan.Version) stale.currentVersionId?.let { current ->
                    SheetRow(EditorWords.ON_TOP, Icons.Outlined.Save, action = true) { edit.saveOnTop(current) }
                }
                SheetRow(EditorWords.COPY, Icons.Outlined.ContentCopy) { edit.saveAsCopy() }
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
        if (edit.textAt != null) TextDialog(edit)
        if (edit.resizing) ResizeDialog(edit)
        // Saved, but earlier versions are still in the file's history: the person says they've seen it before anything else.
        if (edit.purgeLeft) AlertDialog(
            onDismissRequest = {},
            text = { Text(edit.purgeWords) },
            confirmButton = {
                TextButton(onClick = {
                    edit.purgeLeft = false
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
 * The editor's overflow, beside Save: Remove location and camera details, its check the one place that shows it is on,
 * and, for a HEIC, what Save makes, which the line after the save says again by name.
 */
@Composable
private fun More(edit: ImageEdit) {
    val alpine = Alpine.colors
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(enabled = !edit.busy, onClick = { open = true }) { Icon(Icons.Outlined.MoreVert, ImageEditorWords.MORE) }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
            val notes = listOfNotNull(
                ImageEditing.HEIC_NOTE.takeIf { edit.writing == ImageEditing.Kind.HEIC },
                ImageEditing.MOTION_NOTE.takeIf { edit.motion },
            )
            for (note in notes)
                Text(note, Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2),
                    style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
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
                enabled = !edit.motion && !edit.busy,
                onClick = { edit.remove(!edit.removeDetails) },
            )
        }
    }
}

/* Where the shown image sits in the area, and how many screen pixels one full-resolution pixel takes. */
private class Fit(val left: Float, val top: Float, val width: Float, val height: Float, val perFull: Float) {
    fun toFull(at: Offset) = Offset((at.x - left) / perFull, (at.y - top) / perFull)
    fun toScreen(x: Float, y: Float) = Offset(left + x * perFull, top + y * perFull)
}

/* The image as edited, fitted, with the gestures of the tool in use and what it is drawing as it is drawn. */
@Composable
private fun Picture(edit: ImageEdit, modifier: Modifier) {
    val alpine = Alpine.colors
    val image = edit.shown
    BoxWithConstraints(modifier.padding(AlpineSpace.S4), contentAlignment = Alignment.Center) {
        if (image == null) {
            CircularProgressIndicator(color = alpine.primary)
            return@BoxWithConstraints
        }
        val density = LocalDensity.current
        val areaW = with(density) { maxWidth.toPx() }
        val areaH = with(density) { maxHeight.toPx() }
        val fit = remember(image, areaW, areaH, edit.shownScale) {
            val scale = min(areaW / image.width, areaH / image.height)
            val w = image.width * scale
            val h = image.height * scale
            Fit((areaW - w) / 2, (areaH - h) / 2, w, h, scale * edit.shownScale.x.toFloat())
        }
        var dragFrom by remember { mutableStateOf<Offset?>(null) }
        var dragTo by remember { mutableStateOf<Offset?>(null) }
        var stroke by remember { mutableStateOf<List<Offset>>(emptyList()) }
        // Which part of the crop box a drag holds: 0 to 3 a corner (clockwise from the top left), 4 the whole box.
        var holding by remember { mutableStateOf<Int?>(null) }
        val tool = edit.tool
        val handle = with(density) { 28.dp.toPx() }
        val gestures = Modifier.pointerInput(tool, fit) {
            when (tool) {
                null -> {}
                ImageEdit.Tool.TEXT -> detectTapGestures { at ->
                    val full = fit.toFull(at)
                    edit.placeText(EditPoint(full.x.roundToInt(), full.y.roundToInt()))
                }
                ImageEdit.Tool.CROP -> detectDragGestures(
                    onDragStart = { at ->
                        val box = edit.cropBox ?: return@detectDragGestures
                        val corners = listOf(fit.toScreen(box[0], box[1]), fit.toScreen(box[2], box[1]), fit.toScreen(box[2], box[3]), fit.toScreen(box[0], box[3]))
                        holding = corners.indexOfFirst { (it - at).getDistance() < handle }.takeIf { it >= 0 }
                            ?: if (at.x in corners[0].x..corners[2].x && at.y in corners[0].y..corners[2].y) 4 else null
                    },
                    onDragEnd = { holding = null },
                    onDragCancel = { holding = null },
                    onDrag = { change, amount ->
                        change.consume()
                        val box = edit.cropBox ?: return@detectDragGestures
                        val held = holding ?: return@detectDragGestures
                        edit.cropBox = cropDragged(box, held, Offset(amount.x / fit.perFull, amount.y / fit.perFull), change.position.let(fit::toFull),
                            edit.size, edit.cropRatio)
                    },
                )
                ImageEdit.Tool.HIGHLIGHTER -> detectDragGestures(
                    onDragStart = { at -> stroke = listOf(at) },
                    onDragEnd = {
                        val points = stroke.map { fit.toFull(it) }.map { EditPoint(it.x.roundToInt(), it.y.roundToInt()) }
                            .fold(mutableListOf<EditPoint>()) { kept, p -> if (kept.lastOrNull() != p) kept += p; kept }
                        stroke = emptyList()
                        edit.highlight(points)
                    },
                    onDragCancel = { stroke = emptyList() },
                    onDrag = { change, _ -> change.consume(); if (stroke.size < 10_000) stroke = stroke + change.position },
                )
                else -> detectDragGestures(
                    onDragStart = { at -> dragFrom = at; dragTo = at },
                    onDragEnd = {
                        val from = dragFrom?.let(fit::toFull)
                        val to = dragTo?.let(fit::toFull)
                        dragFrom = null
                        dragTo = null
                        if (from != null && to != null) when (tool) {
                            ImageEdit.Tool.REDACT -> edit.redact(from.x, from.y, to.x, to.y)
                            ImageEdit.Tool.BOX -> edit.box(from.x, from.y, to.x, to.y)
                            ImageEdit.Tool.ARROW -> edit.arrow(from.x, from.y, to.x, to.y)
                            else -> {}
                        }
                    },
                    onDragCancel = { dragFrom = null; dragTo = null },
                    onDrag = { change, _ -> change.consume(); dragTo = change.position },
                )
            }
        }
        Canvas(Modifier.fillMaxSize().then(gestures).semantics { contentDescription = edit.target.name }) {
            drawImage(image, dstOffset = IntOffset(fit.left.roundToInt(), fit.top.roundToInt()),
                dstSize = IntSize(fit.width.roundToInt().coerceAtLeast(1), fit.height.roundToInt().coerceAtLeast(1)))
            val colour = Color(ImageRender.argb(edit.colour))
            val from = dragFrom
            val to = dragTo
            if (from != null && to != null) {
                val topLeft = Offset(min(from.x, to.x), min(from.y, to.y))
                val area = Size(abs(to.x - from.x), abs(to.y - from.y))
                val width = edit.strokeWidth.toFloat() * fit.perFull
                when (tool) {
                    ImageEdit.Tool.REDACT -> drawRect(Color(ImageRender.argb(edit.redactColour)), topLeft, area)
                    ImageEdit.Tool.BOX -> drawRect(colour, topLeft, area, style = Stroke(width.coerceAtLeast(1f)))
                    ImageEdit.Tool.ARROW -> drawLine(colour, from, to, width.coerceAtLeast(1f), cap = StrokeCap.Round)
                    else -> {}
                }
            }
            if (stroke.isNotEmpty()) {
                val path = Path().apply {
                    moveTo(stroke[0].x, stroke[0].y)
                    for (p in stroke.drop(1)) lineTo(p.x, p.y)
                    if (stroke.size == 1) lineTo(stroke[0].x, stroke[0].y)
                }
                drawPath(path, colour, alpha = 0.4f, style = Stroke((edit.strokeWidth.toFloat() * fit.perFull).coerceAtLeast(1f), cap = StrokeCap.Round, join = StrokeJoin.Round))
            }
            edit.cropBox?.let { box ->
                val tl = fit.toScreen(box[0], box[1])
                val br = fit.toScreen(box[2], box[3])
                val shade = Color.Black.copy(alpha = 0.5f)
                drawRect(shade, Offset(fit.left, fit.top), Size(fit.width, tl.y - fit.top))
                drawRect(shade, Offset(fit.left, br.y), Size(fit.width, fit.top + fit.height - br.y))
                drawRect(shade, Offset(fit.left, tl.y), Size(tl.x - fit.left, br.y - tl.y))
                drawRect(shade, Offset(br.x, tl.y), Size(fit.left + fit.width - br.x, br.y - tl.y))
                drawRect(Color.White, tl, Size(br.x - tl.x, br.y - tl.y), style = Stroke(2.dp.toPx()))
                for (corner in listOf(tl, Offset(br.x, tl.y), br, Offset(tl.x, br.y))) drawCircle(Color.White, 8.dp.toPx(), corner)
            }
        }
    }
}

/*
 * The crop box after a drag: a corner moves (the opposite one stays; with a ratio the box keeps it) or the whole box moves,
 * held inside the image and at least one pixel.
 */
private fun cropDragged(box: List<Float>, held: Int, by: Offset, at: Offset, size: IntSize, ratio: Pair<Int, Int>?): List<Float> {
    val (w, h) = size.width.toFloat() to size.height.toFloat()
    if (held == 4) {
        val dx = by.x.coerceIn(-box[0], w - box[2])
        val dy = by.y.coerceIn(-box[1], h - box[3])
        return listOf(box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy)
    }
    // The opposite corner stays where it is.
    val fixedX = if (held == 0 || held == 3) box[2] else box[0]
    val fixedY = if (held == 0 || held == 1) box[3] else box[1]
    var x = at.x.coerceIn(0f, w)
    var y = at.y.coerceIn(0f, h)
    if (ratio != null) {
        val (a, b) = if (h > w) ratio.second to ratio.first else ratio
        val across = abs(x - fixedX)
        val down = abs(y - fixedY)
        // The larger of the two leads; the box never leaves the image.
        var width = max(across, down * a / b)
        val roomX = if (x < fixedX) fixedX else w - fixedX
        val roomY = if (y < fixedY) fixedY else h - fixedY
        width = min(width, min(roomX, roomY * a / b))
        val height = width * b / a
        x = if (x < fixedX) fixedX - width else fixedX + width
        y = if (y < fixedY) fixedY - height else fixedY + height
    }
    val left = min(x, fixedX)
    val right = max(x, fixedX).coerceAtLeast(left + 1)
    val top = min(y, fixedY)
    val bottom = max(y, fixedY).coerceAtLeast(top + 1)
    return listOf(left, top, right, bottom)
}

/* The tools under the image: what the tool in use asks (ratios, colours), then the tools. */
@Composable
private fun Tools(edit: ImageEdit) {
    val alpine = Alpine.colors
    Column(Modifier.fillMaxWidth().background(alpine.surface).navigationBarsPadding()) {
        // The same height whatever is said or picked, so the image never moves under a finger: the status line is always
        // there (empty when there is nothing to say), and so is the row of the tool's options.
        Note(edit.failure ?: edit.status ?: "", failed = edit.failure != null)
        Box(Modifier.fillMaxWidth().height(52.dp), contentAlignment = Alignment.CenterStart) {
            when (edit.tool) {
                ImageEdit.Tool.CROP -> Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                    // The ratios scroll; Cancel and Apply stay in reach.
                    Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                        for ((label, ratio) in listOf(ImageEditorWords.FREE to null, ImageEditorWords.SQUARE to (1 to 1), "4:3" to (4 to 3), "3:2" to (3 to 2), "16:9" to (16 to 9))) {
                            FilterChip(selected = edit.cropRatio == ratio, onClick = { edit.ratio(ratio) }, label = { Text(label) })
                        }
                    }
                    TextButton(onClick = { edit.pick(null) }) { Text(EditorWords.CANCEL) }
                    TextButton(onClick = edit::applyCrop) { Text(ImageEditorWords.APPLY) }
                }
                ImageEdit.Tool.REDACT -> Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    for (colour in ImageEditing.REDACT_COLOURS) FilterChip(selected = edit.redactColour == colour, onClick = { edit.redactColour = colour },
                        label = { Text(ImageEditorWords.colour(colour)) })
                }
                ImageEdit.Tool.ARROW, ImageEdit.Tool.BOX, ImageEdit.Tool.HIGHLIGHTER, ImageEdit.Tool.TEXT ->
                    Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                        for (colour in ImageEditing.COLOURS) Swatch(colour, edit.colour == colour) { edit.colour = colour }
                    }
                null -> {}
            }
        }
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S2, vertical = AlpineSpace.S1)) {
            val idle = !edit.busy
            ToolButton(Icons.Outlined.Crop, ImageEditorWords.CROP, selected = edit.tool == ImageEdit.Tool.CROP, enabled = idle) { edit.pick(ImageEdit.Tool.CROP) }
            ToolButton(Icons.AutoMirrored.Outlined.RotateLeft, ImageEditorWords.ROTATE_LEFT, enabled = idle) { edit.add(ImageEditOp.Rotate(3u)) }
            ToolButton(Icons.AutoMirrored.Outlined.RotateRight, ImageEditorWords.ROTATE_RIGHT, enabled = idle) { edit.add(ImageEditOp.Rotate(1u)) }
            ToolButton(Icons.Outlined.Flip, ImageEditorWords.FLIP_HORIZONTAL, enabled = idle) { edit.add(ImageEditOp.Flip(true)) }
            ToolButton(Icons.Outlined.Flip, ImageEditorWords.FLIP_VERTICAL, enabled = idle, turned = true) { edit.add(ImageEditOp.Flip(false)) }
            ToolButton(Icons.Outlined.PhotoSizeSelectLarge, ImageEditorWords.RESIZE, enabled = idle) { edit.openResize() }
            ToolButton(Icons.Outlined.Rectangle, ImageEditorWords.REDACT, selected = edit.tool == ImageEdit.Tool.REDACT, enabled = idle) { edit.pick(ImageEdit.Tool.REDACT) }
            ToolButton(Icons.Outlined.NorthEast, ImageEditorWords.ARROW, selected = edit.tool == ImageEdit.Tool.ARROW, enabled = idle) { edit.pick(ImageEdit.Tool.ARROW) }
            ToolButton(Icons.Outlined.CropSquare, ImageEditorWords.BOX, selected = edit.tool == ImageEdit.Tool.BOX, enabled = idle) { edit.pick(ImageEdit.Tool.BOX) }
            ToolButton(Icons.Outlined.Highlight, ImageEditorWords.HIGHLIGHTER, selected = edit.tool == ImageEdit.Tool.HIGHLIGHTER, enabled = idle) { edit.pick(ImageEdit.Tool.HIGHLIGHTER) }
            ToolButton(Icons.Outlined.TextFields, ImageEditorWords.TEXT, selected = edit.tool == ImageEdit.Tool.TEXT, enabled = idle) { edit.pick(ImageEdit.Tool.TEXT) }
        }
    }
}

/* One tool: its icon (a toggle for the tools that draw) and its name under it. */
@Composable
private fun ToolButton(icon: ImageVector, label: String, selected: Boolean = false, enabled: Boolean = true, turned: Boolean = false, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Column(Modifier.width(76.dp).padding(vertical = AlpineSpace.S1), horizontalAlignment = Alignment.CenterHorizontally) {
        FilledTonalIconToggleButton(checked = selected, onCheckedChange = { onClick() }, enabled = enabled, modifier = Modifier.size(44.dp)) {
            Icon(icon, label, modifier = if (turned) Modifier.rotate(90f) else Modifier)
        }
        Text(label, style = MaterialTheme.typography.labelSmall, color = if (enabled) alpine.ink else alpine.inkMuted, maxLines = 2,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center)
    }
}

/* A colour to draw in: a round swatch, ringed when chosen. */
@Composable
private fun Swatch(colour: EditColour, chosen: Boolean, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Box(Modifier.size(44.dp).clickable(onClick = onClick).semantics { contentDescription = ImageEditorWords.colour(colour) }, contentAlignment = Alignment.Center) {
        Box(Modifier.size(32.dp).background(Color(ImageRender.argb(colour)), CircleShape)
            .border(if (chosen) 3.dp else 1.dp, if (chosen) alpine.primary else alpine.divider, CircleShape))
    }
}

@Composable
private fun Note(text: String, failed: Boolean = false) {
    val alpine = Alpine.colors
    Text(text, style = MaterialTheme.typography.bodySmall, color = if (failed) alpine.danger else alpine.inkMuted,
        modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S1))
}

/* The text to place where the person tapped: one field, Add. */
@Composable
private fun TextDialog(edit: ImageEdit) {
    val words = edit.textDraft
    val focus = remember { androidx.compose.ui.focus.FocusRequester() }
    LaunchedEffect(focus) { focus.requestFocus() }
    AlertDialog(
        onDismissRequest = edit::cancelText,
        title = { Text(ImageEditorWords.TEXT) },
        text = {
            // No suggestions and no keyboard learning, as the text editor's fields: what is written on a photo stays out of it.
            EditorInput {
                OutlinedTextField(words, { edit.textDraft = it.take(500) }, label = { Text(ImageEditorWords.TEXT) }, singleLine = true,
                    modifier = Modifier.focusRequester(focus))
            }
        },
        confirmButton = { TextButton(enabled = words.isNotBlank(), onClick = { edit.text(words) }) { Text(ImageEditorWords.ADD) } },
        dismissButton = { TextButton(onClick = edit::cancelText) { Text(EditorWords.CANCEL) } },
    )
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
