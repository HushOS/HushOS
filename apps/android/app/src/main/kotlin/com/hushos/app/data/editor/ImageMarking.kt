package com.hushos.app.data.editor

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.core.EditPoint
import com.hushos.core.EditSpot
import com.hushos.core.ImageEditOp
import com.hushos.core.MarkHandle
import com.hushos.core.MarkKind
import com.hushos.core.MarkMap
import com.hushos.core.MarkOrder
import com.hushos.core.MarkOutline
import com.hushos.core.MarkReach
import com.hushos.core.MarkReordered
import com.hushos.core.MarkShape
import com.hushos.core.imageEditSize
import com.hushos.core.imageEditText
import com.hushos.core.imageMarkAngle
import com.hushos.core.imageMarkCopied
import com.hushos.core.imageMarkDragged
import com.hushos.core.imageMarkMap
import com.hushos.core.imageMarkNudged
import com.hushos.core.imageMarkOutlines
import com.hushos.core.imageMarkPress
import com.hushos.core.imageMarkReordered
import com.hushos.core.imageMarkShape
import com.hushos.core.imageMarkSizes
import com.hushos.core.imageMarkTurned
import com.hushos.core.imageMarkUnder
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/* Whether an operation is a mark, rather than a crop, a turn, a flip or a resize under them. */
val ImageEditOp.isMark: Boolean get() = when (this) {
    is ImageEditOp.Crop, is ImageEditOp.Rotate, is ImageEditOp.Flip, is ImageEditOp.Resize -> false
    else -> true
}

/*
 * The session's operations with Undo and Redo over whole lists (a change may replace one in the middle as well as add or
 * remove one), Remove location and camera details (off each time the editor opens, never part of Undo), and the edit a save's
 * question holds (`held`): while it is asked about nothing changes the edit, and the save renders exactly what the question
 * described. `joins`: what the last step was part of; a change of
 * the same name right after it joins it (a slider or a colour being dragged).
 */
data class EditList(val operations: List<ImageEditOp> = emptyList(), val past: List<List<ImageEditOp>> = emptyList(),
                    val future: List<List<ImageEditOp>> = emptyList(), val held: PictureEdit? = null, val joins: String? = null,
                    val removeDetails: Boolean = false) {
    val edit: PictureEdit get() = PictureEdit(operations, removeDetails)
    val canUndo: Boolean get() = held == null && past.isNotEmpty()
    val canRedo: Boolean get() = held == null && future.isNotEmpty()

    /* `next` from here on: one step, however much changed, and none when it is the list it was; null (refused) while held. */
    fun change(next: List<ImageEditOp>, joining: String? = null): EditList? = when {
        held != null -> null
        next == operations -> this
        joining != null && joining == joins -> copy(operations = next, future = emptyList())
        else -> copy(operations = next, past = (past + listOf(operations)).takeLast(MOST), future = emptyList(), joins = joining)
    }

    /* One more operation at the end. */
    fun add(op: ImageEditOp): EditList? = change(operations + op)

    fun undo(): EditList? = if (!canUndo) null else copy(operations = past.last(), past = past.dropLast(1), future = future + listOf(operations), joins = null)

    fun redo(): EditList? = if (!canRedo) null else copy(operations = future.last(), past = past + listOf(operations), future = future.dropLast(1), joins = null)

    /* Remove location and camera details turned on or off; null (refused) while a question holds the edit. */
    fun remove(details: Boolean): EditList? = if (held != null) null else copy(removeDetails = details)

    /* A question opens: the edit it describes, held until it is answered or put away. */
    fun hold(): EditList = if (held != null) this else copy(held = edit)

    fun release(): EditList = copy(held = null)

    /*
     * The mark still selected after Undo or Redo went from `before` to this list: the same one, wherever it is in the list now
     * (one was added, removed or moved past others), or changed in its place with all the others as they were. None when that
     * can't be told, as with two alike: whatever is in its place may be another, and Delete would take that away.
     */
    fun stillSelected(selected: Int?, before: List<ImageEditOp>): Int? {
        val was = selected?.let(before::getOrNull)?.takeIf { it.isMark } ?: return null
        val same = operations.indices.filter { operations[it] == was }
        if (same.size == 1 && before.count { it == was } == 1) return same[0]
        val here = before.size == operations.size && was::class == operations[selected]::class &&
            before.indices.all { it == selected || before[it] == operations[it] }
        return selected.takeIf { here }
    }

    companion object {
        /* How many steps Undo goes back: past it the oldest is forgotten. */
        const val MOST = 1_000
    }
}

/*
 * One image's marks while they are edited (docs/editing-design.md, "As built: marks that stay objects"; the web's
 * image-stage.tsx and image-editor.tsx, iOS's ImageMarking): the list with Undo, which mark is selected, the text being
 * typed on the picture, and what a finger does. Points are the finished picture's full-resolution pixels; `unit` is how many
 * of them one dp of the screen is. What a press takes and what a drag makes of it are the core's. A drag changes `live` alone
 * until the finger lifts, so it is one step of Undo. `textWidth`: a text's widest line in its own pixels, as this phone's
 * font draws it.
 *
 * Held by the editor's session in memory (a rotation or a fold keeps it), never in the saved-state bundle, where what is
 * written on a photo would be in plaintext.
 */
class ImageMarking(val width: Int, val height: Int, private val textWidth: (ImageEditOp.Text) -> Double) {
    enum class Tool { REDACT, ARROW, BOX, HIGHLIGHTER, TEXT }

    /* What the next mark of a tool is drawn with: its colour, and how many times the usual size. */
    data class Look(val colour: UInt, val times: Double = 1.0)

    /* A text being typed: the mark as it is so far, its place in the list, and whether it was already in it. */
    data class Typing(val operation: ImageEditOp.Text, val index: Int, val existing: Boolean)

    data class Placed(val index: Int, val operation: ImageEditOp)

    /* A point of the finished picture. */
    data class Spot(val x: Double, val y: Double)

    var list by mutableStateOf(EditList()); private set
    var selected by mutableStateOf<Int?>(null); private set
    var typing by mutableStateOf<Typing?>(null); private set
    /* The mark being dragged or drawn, as the finger has it now. */
    var live by mutableStateOf<Placed?>(null); private set
    var tool by mutableStateOf<Tool?>(null); private set
    var looks by mutableStateOf(FIRST_LOOKS); private set
    /* The last change was refused because an edit holds no more. */
    var full by mutableStateOf(false); private set

    /* Changes that come back from a draft, over what was saved of them: one step, so Undo goes back to that. */
    fun restore(work: PictureWork) {
        list = EditList(work.saved.operations, removeDetails = work.changes.removeDetails).let { it.change(work.changes.operations) ?: it }
    }

    private sealed interface Press {
        data class Grab(val index: Int, val handle: MarkHandle, val from: Spot, val list: List<ImageEditOp>, val at: Int, val width: Double) : Press
        data class Draw(val tool: Tool, val from: Spot) : Press
        data class Empty(val from: Spot) : Press
        /* A text was finished by it, and that is all it did. */
        data object Finished : Press
    }

    private var press: Press? = null
    /* The list a finger took what it holds from: let go over another, it changes nothing. */
    private var began = emptyList<ImageEditOp>()
    private var moved = false
    private val line = mutableListOf<EditPoint>()
    private var tapped: Triple<Int, Spot, Long>? = null
    /* Moved on by every slider or colour that begins: what the changes made by one of them are named. */
    private var run = 0

    // What is shown.

    /* The list with the text as typed so far in its place; none kept while it is blank. What Save and Close go by. */
    val operations: List<ImageEditOp> get() = with(typing, list.operations)

    /* What a save of it as it is now would be of. */
    val edit: PictureEdit get() = PictureEdit(operations, list.removeDetails)

    private fun with(typing: Typing?, list: List<ImageEditOp>): List<ImageEditOp> {
        if (typing == null) return list
        val kept = kept(typing.operation.text)?.let { typing.operation.copy(text = it) }
        return when {
            !typing.existing -> if (kept == null) list else list + kept
            kept == null -> list.filterIndexed { at, _ -> at != typing.index }
            else -> list.mapIndexed { at, op -> if (at == typing.index) kept else op }
        }
    }

    /* The mark drawn over the picture rather than in it, and its place: the one a finger has, or the one typed. */
    val floating: Placed? get() = live ?: typing?.let { Placed(it.index, it.operation) }

    /* The list as it is on screen this moment, the floating mark in its place. */
    val shown: List<ImageEditOp> get() {
        val here = floating ?: return list.operations
        return if (here.index in list.operations.indices) list.operations.mapIndexed { at, op -> if (at == here.index) here.operation else op }
            else list.operations + here.operation
    }

    /* What is drawn now: `previewed` is the list the finished picture shows, behind by a moment after a change. */
    sealed interface Drawn {
        /* The picture under this mark, it, and the picture over it. */
        data class Layered(val index: Int) : Drawn
        /* The finished picture as it is, and over it the marks of these places, just drawn and not in it yet. */
        data class Finished(val then: List<Int>) : Drawn
    }

    /*
     * A mark that is moved, typed or changed is drawn apart only between what is under and over it (`layered`: those are drawn
     * for its place in the list as it is). Until they are, the finished picture stays: drawn over it, a mark would show what a
     * redaction above it hides. Only marks the picture hasn't got yet, over all it has, go on top.
     */
    fun drawn(previewed: List<ImageEditOp>, layered: (List<ImageEditOp>, Int) -> Boolean): Drawn {
        val shown = shown
        val apart = floating?.index ?: if (previewed == shown) null else selected
        if (apart != null && apart in shown.indices && layered(shown, apart)) return Drawn.Layered(apart)
        val new = shown.drop(previewed.size)
        val over = shown.size > previewed.size && shown.take(previewed.size) == previewed && new.all { it.isMark }
        return Drawn.Finished(if (over) (previewed.size until shown.size).toList() else emptyList())
    }

    /*
     * What the crops, turns, flips and resizes make of the picture: its size, and the way from each mark's image to it, asked of
     * the core once a list and mark. Every call hands a list over whole, long strokes and all, and a drag draws at every frame.
     */
    private class Geometry(val list: List<ImageEditOp>) {
        var size: Pair<Int, Int>? = null
        val maps = mutableMapOf<Int, MarkMap?>()
    }

    private var known = Geometry(emptyList())
    private fun geometry(): Geometry {
        val now = list.operations
        if (known.list !== now) known = Geometry(now)
        return known
    }

    /* How often the core was asked for one of them. */
    internal var geometryAsked = 0; private set

    /* A mark (or what stands for one) with only what is played round it: all its place on the picture goes by. */
    private fun alone(mark: ImageEditOp, index: Int): Pair<List<ImageEditOp>, Int> {
        val before = list.operations.take(index).filterNot { it.isMark }
        return before + mark + list.operations.drop(index + 1).filterNot { it.isMark } to before.size
    }

    val size: Pair<Int, Int> get() = geometry().run {
        size ?: (imageEditSize(width.toUInt(), height.toUInt(), list.filterNot { it.isMark })?.let { it.width.toInt() to it.height.toInt() } ?: (this@ImageMarking.width to this@ImageMarking.height))
            .also { size = it; geometryAsked++ }
    }

    /* How the image the mark at `index` is drawn on lies on the finished picture, one just drawn or typed at the end included. */
    fun map(index: Int): MarkMap? = geometry().maps.getOrPut(index) {
        geometryAsked++
        val (reduced, at) = alone(ImageEditOp.Redact(0u, 0u, 1u, 1u, 0u), index)
        imageMarkMap(width.toUInt(), height.toUInt(), reduced, at.toUInt())
    }

    val mark: ImageEditOp? get() = selected?.let { list.operations.getOrNull(it) }?.takeIf { it.isMark }

    /* Whose settings the bar shows: the selected mark's, or with a tool and nothing selected the next one's. */
    val settings: Tool? get() = mark?.let(::kind) ?: tool

    val colour: UInt get() = when (val op = mark) {
        is ImageEditOp.Redact -> op.colour
        is ImageEditOp.Arrow -> op.colour
        is ImageEditOp.Box -> op.colour
        is ImageEditOp.Highlight -> op.colour
        is ImageEditOp.Text -> op.colour
        else -> looks[tool]?.colour ?: 0u
    }

    /* The least, the usual and the most the size control offers here; null for a redaction, which has no size. */
    val sizes: Triple<UInt, UInt, UInt>? get() {
        val kind = settings?.let(::markKind) ?: return null
        val (w, h) = selected?.takeIf { mark != null }?.let { at -> imageEditSize(width.toUInt(), height.toUInt(), list.operations.take(at)) }
            ?.let { it.width.toInt() to it.height.toInt() } ?: size
        val sizes = imageMarkSizes(kind, w.toUInt(), h.toUInt())
        return Triple(sizes[0], sizes[1], sizes[2])
    }

    val markSize: UInt get() = when (val op = mark) {
        is ImageEditOp.Arrow -> op.stroke
        is ImageEditOp.Box -> op.stroke
        is ImageEditOp.Highlight -> op.stroke
        is ImageEditOp.Text -> op.size
        else -> tool?.let(::nextSize) ?: 1u
    }

    private fun nextSize(tool: Tool): UInt {
        val kind = markKind(tool) ?: return 1u
        val usual = imageMarkSizes(kind, size.first.toUInt(), size.second.toUInt())[1].toDouble()
        return max(1, (usual * (looks[tool]?.times ?: 1.0)).roundToInt()).toUInt()
    }

    private fun widthOf(op: ImageEditOp) = if (op is ImageEditOp.Text) textWidth(op) else 0.0

    /* Where a mark is on the finished picture, for its outline, its handles and its place for TalkBack. */
    fun shape(index: Int, unit: Double, handles: Boolean): MarkShape? {
        val op = shown.getOrNull(index) ?: return null
        val (reduced, at) = alone(op, index)
        return imageMarkShape(width.toUInt(), height.toUInt(), reduced, at.toUInt(), widthOf(op), if (handles) near(unit) else MarkReach(0.0, 0.0, 0.0))
    }

    private var outlined: Pair<List<ImageEditOp>, List<MarkOutline>>? = null

    /*
     * Every mark's outline on the finished picture, for the screen reader's elements: one call to the core for a list, kept until
     * it changes (each call hands the whole list over).
     */
    val outlines: List<MarkOutline> get() {
        val now = list.operations
        outlined?.takeIf { it.first === now }?.let { return it.second }
        return imageMarkOutlines(width.toUInt(), height.toUInt(), now, now.map(::widthOf)).also { outlined = now to it }
    }

    private fun near(unit: Double) = MarkReach(SLOP * unit, REACH * unit, ARM * unit)

    // The list.

    /* `next` as the list: refused, and said (`full`), when no save would take it. */
    private fun change(next: List<ImageEditOp>, joining: String? = null): Boolean {
        if (next.size > ImageEditing.MAX_OPERATIONS) {
            full = true
            return false
        }
        if (imageEditSize(width.toUInt(), height.toUInt(), next) == null) return false
        list = list.change(next, joining) ?: return false
        return true
    }

    fun clearFull() { full = false }

    /* Records a crop, a turn, a flip or a resize (or a mark), as one step. */
    fun add(op: ImageEditOp) {
        settleAll()
        change(list.operations + op)
    }

    fun undo() = step { it.undo() }
    fun redo() = step { it.redo() }

    private fun step(to: (EditList) -> EditList?) {
        settleAll()
        val before = list.operations
        list = to(list) ?: return
        selected = list.stillSelected(selected, before)
    }

    /* A question about the edit, or its save: what was typed or dragged is in it, and nothing changes it until `release`. */
    fun hold(): PictureEdit {
        settleAll()
        list = list.hold()
        return list.edit
    }

    /* Remove location and camera details; false (refused) while the edit is held. */
    fun remove(details: Boolean): Boolean {
        list = list.remove(details) ?: return false
        return true
    }

    fun release() { list = list.release() }

    /* What was typed or dragged taken into the list, which a save then goes by. */
    fun settle(): List<ImageEditOp> {
        settleAll()
        return list.operations
    }

    fun choose(next: Tool?) {
        settleAll()
        selected = null
        tool = next
    }

    fun select(index: Int?) {
        settleAll()
        if (list.held != null) return
        selected = index
        run++
    }

    private fun replace(op: ImageEditOp?, joining: String? = null) {
        val at = selected ?: return
        if (op != null) change(list.operations.mapIndexed { index, was -> if (index == at) op else was }, joining)
    }

    // Whatever changes a mark takes what is being typed into the list first: the bar is there while the keyboard is.

    /* A slider or the colours open, or a slider is taken again: what it changes next is another step. */
    fun beginRun() { run++ }

    /* One of the offered colours: a change of its own, whatever was tried before it or is after. */
    fun pick(colour: UInt) {
        beginRun()
        recolour(colour)
        beginRun()
    }

    fun recolour(colour: UInt) {
        settleAll()
        setLook { it.copy(colour = colour) }
        replace(when (val op = mark) {
            is ImageEditOp.Redact -> op.copy(colour = colour)
            is ImageEditOp.Arrow -> op.copy(colour = colour)
            is ImageEditOp.Box -> op.copy(colour = colour)
            is ImageEditOp.Highlight -> op.copy(colour = colour)
            is ImageEditOp.Text -> op.copy(colour = colour)
            else -> null
        }, "look $run")
    }

    fun resize(size: UInt) {
        settleAll()
        val (_, usual, _) = sizes ?: return
        setLook { it.copy(times = size.toDouble() / usual.toDouble()) }
        replace(when (val op = mark) {
            is ImageEditOp.Arrow -> op.copy(stroke = size)
            is ImageEditOp.Box -> op.copy(stroke = size)
            is ImageEditOp.Highlight -> op.copy(stroke = size)
            is ImageEditOp.Text -> op.copy(size = size)
            else -> null
        }, "look $run")
    }

    /* The chosen tool goes on drawing as what it just drew now looks. */
    private fun setLook(set: (Look) -> Look) {
        val kind = settings ?: return
        if (mark != null && kind != tool) return
        looks = looks + (kind to set(looks.getValue(kind)))
    }

    fun delete() {
        settleAll()
        val at = selected?.takeIf { mark != null } ?: return
        if (change(list.operations.filterIndexed { index, _ -> index != at })) selected = null
    }

    /* A copy a little way off, right over the one it is a copy of. */
    fun duplicate(unit: Double) {
        settleAll()
        val at = selected ?: return
        val op = mark ?: return
        val copy = imageMarkCopied(width.toUInt(), height.toUInt(), list.operations, at.toUInt(), 20 * unit, widthOf(op)) ?: return
        if (change(list.operations.take(at + 1) + copy + list.operations.drop(at + 1))) selected = at + 1
    }

    /* Where the selected mark would go; null where it can't (it is there already, or is a redaction, which keeps its place). */
    private fun ordered(order: MarkOrder): MarkReordered? =
        selected?.takeIf { mark != null }?.let { imageMarkReordered(width.toUInt(), height.toUInt(), list.operations, it.toUInt(), order) }

    fun canGo(order: MarkOrder): Boolean = ordered(order) != null

    fun go(order: MarkOrder) {
        settleAll()
        val next = ordered(order) ?: return
        if (change(next.operations)) selected = next.index.toInt()
    }

    /* A step for TalkBack: by dp on screen, or a turn by degrees, clockwise as it is seen. */
    fun nudge(x: Double, y: Double, unit: Double) {
        settleAll()
        val at = selected ?: return
        val op = mark ?: return
        replace(imageMarkNudged(width.toUInt(), height.toUInt(), list.operations, at.toUInt(), x * unit, y * unit, widthOf(op)))
    }

    fun turn(degrees: Int) {
        settleAll()
        val at = selected ?: return
        val op = mark ?: return
        replace(imageMarkTurned(width.toUInt(), height.toUInt(), list.operations, at.toUInt(), degrees * 10, widthOf(op)))
    }

    /* How far the selected mark is turned, in degrees as it is seen; null for what isn't turned. */
    val angle: Double? get() = selected?.let { index -> shown.getOrNull(index)?.let { alone(it, index) } }
        ?.let { (reduced, at) -> imageMarkAngle(width.toUInt(), height.toUInt(), reduced, at.toUInt()) }?.let { it.toDouble() / 10 }

    // Typing.

    private fun type(op: ImageEditOp.Text, index: Int, existing: Boolean) {
        if (list.held != null) return
        if (!existing && list.operations.size >= ImageEditing.MAX_OPERATIONS) {
            full = true
            return
        }
        typing = Typing(op, index, existing)
        selected = if (existing) index else null
    }

    fun editText(index: Int) {
        settleAll()
        (list.operations.getOrNull(index) as? ImageEditOp.Text)?.let { type(it, index, existing = true) }
    }

    /*
     * What the field holds now, as a text holds it (every line break one LF, no other control characters), and of what was put in
     * only as much as there is room for, never the end of what was there.
     */
    fun typed(text: String) {
        val now = typing ?: return
        typing = now.copy(operation = now.operation.copy(text = imageEditText(now.operation.text, text)))
    }

    /* The text being typed, taken into the list as it is (nothing while it is blank), and selected. */
    fun finishTyping() {
        val was = typing ?: return
        val next = with(was, list.operations)
        val kept = next.size == list.operations.size + if (was.existing) 0 else 1
        typing = null
        change(next)
        selected = if (kept) was.index else null
    }

    // A finger.

    private fun under(at: Spot, unit: Double): Int? =
        imageMarkUnder(width.toUInt(), height.toUInt(), list.operations, EditSpot(at.x, at.y), SLOP * unit, list.operations.map(::widthOf))?.toInt()

    private fun onPicture(at: Spot) = size.let { (wide, tall) -> at.x in 0.0..wide.toDouble() && at.y in 0.0..tall.toDouble() }

    fun pressed(at: Spot, unit: Double) {
        if (press != null || list.held != null) return
        moved = false
        if (typing != null) {
            finishTyping()
            press = Press.Finished
            return
        }
        began = list.operations
        val grab = imageMarkPress(width.toUInt(), height.toUInt(), list.operations, selected?.toUInt(), tool != null, EditSpot(at.x, at.y), near(unit),
            list.operations.map(::widthOf))
        val chosen = tool
        when {
            grab != null -> {
                val index = grab.index.toInt()
                selected = index
                // Only the mark and what is played over it go to the core with every move of the finger.
                val op = list.operations[index]
                val (reduced, place) = alone(op, index)
                press = Press.Grab(index, grab.handle, at, reduced, place, widthOf(op))
            }
            // A new mark starts on the picture; the handles of one at its edge are outside it.
            chosen != null && onPicture(at) -> {
                line.clear()
                line += EditPoint(at.x.roundToInt(), at.y.roundToInt())
                press = Press.Draw(chosen, at)
            }
            else -> press = Press.Empty(at)
        }
    }

    fun dragged(to: Spot, unit: Double) {
        when (val held = press) {
            is Press.Grab -> {
                if (!passed(held.from, to, unit)) return
                imageMarkDragged(width.toUInt(), height.toUInt(), held.list, held.at.toUInt(), held.handle, EditSpot(held.from.x, held.from.y), EditSpot(to.x, to.y),
                    held.width, unit, false)?.let { live = Placed(held.index, it) }
            }
            is Press.Draw -> {
                // A drag with Text is no tap, though it draws nothing: no keyboard when it ends.
                if (!passed(held.from, to, unit) || held.tool == Tool.TEXT) return
                if (list.operations.size >= ImageEditing.MAX_OPERATIONS) {
                    full = true
                    press = Press.Finished
                    return
                }
                live = drawn(held.tool, held.from, to, unit)?.let { Placed(list.operations.size, it) }
            }
            else -> {}
        }
    }

    private fun passed(from: Spot, at: Spot, unit: Double): Boolean {
        if (!moved && hypot(at.x - from.x, at.y - from.y) >= TAP * unit) moved = true
        return moved
    }

    /* The mark a drag of a tool draws; null for one too short to be one. */
    private fun drawn(tool: Tool, from: Spot, to: Spot, unit: Double): ImageEditOp? {
        val colour = looks.getValue(tool).colour
        val stroke = nextSize(tool)
        val (wide, tall) = size
        val x0 = min(from.x, to.x).coerceIn(0.0, wide.toDouble())
        val x1 = max(from.x, to.x).coerceIn(0.0, wide.toDouble())
        val y0 = min(from.y, to.y).coerceIn(0.0, tall.toDouble())
        val y1 = max(from.y, to.y).coerceIn(0.0, tall.toDouble())
        return when (tool) {
            Tool.REDACT -> {
                // Inside the image, whole pixels, covering every pixel the box touches.
                if (x1 - x0 < unit || y1 - y0 < unit) return null
                val (left, top) = floor(x0).toInt() to floor(y0).toInt()
                val (right, bottom) = ceil(x1).toInt() to ceil(y1).toInt()
                if (right <= left || bottom <= top) null
                else ImageEditOp.Redact(left.toUInt(), top.toUInt(), (right - left).toUInt(), (bottom - top).toUInt(), colour)
            }
            Tool.BOX -> {
                if (x1 - x0 < unit || y1 - y0 < unit) return null
                val (left, top) = x0.roundToInt() to y0.roundToInt()
                ImageEditOp.Box(left, top, max(1, x1.roundToInt() - left).toUInt(), max(1, y1.roundToInt() - top).toUInt(), colour, stroke, 0u)
            }
            Tool.ARROW -> ImageEditOp.Arrow(from.x.roundToInt(), from.y.roundToInt(), to.x.roundToInt(), to.y.roundToInt(), colour, stroke)
            Tool.HIGHLIGHTER -> {
                val last = line.last()
                val (x, y) = to.x.roundToInt() to to.y.roundToInt()
                if (line.size < ImageEditing.MAX_POINTS && hypot((x - last.x).toDouble(), (y - last.y).toDouble()) >= unit) line += EditPoint(x, y)
                ImageEditOp.Highlight(line.toList(), colour, stroke, 0u)
            }
            Tool.TEXT -> null
        }
    }

    /* The finger lifts: a drag leaves what it made, a tap picks, opens a text, or starts one. */
    fun released(unit: Double, now: Long = System.currentTimeMillis()) {
        val was = press ?: return
        if (moved) return endDrag()
        press = null
        line.clear()
        when (was) {
            Press.Finished -> {}
            // A tap on a small mark is often on one of its handles: it counts where there is ink under it.
            is Press.Grab -> if (was.handle == MarkHandle.MOVE || (was.handle != MarkHandle.ROTATE && under(was.from, unit) != null)) tap(was.from, unit, now, held = true)
            is Press.Draw -> tap(was.from, unit, now, held = false)
            is Press.Empty -> tap(was.from, unit, now, held = false)
        }
    }

    private fun tap(at: Spot, unit: Double, now: Long, held: Boolean) {
        val index = under(at, unit)
        val before = tapped
        tapped = index?.let { Triple(it, at, now) }
        if (index != null && list.operations[index] is ImageEditOp.Text) {
            val twice = before != null && before.first == index && now - before.third < DOUBLE && hypot(before.second.x - at.x, before.second.y - at.y) < 20 * unit
            if (twice || tool == Tool.TEXT) return editText(index)
        }
        // Over another mark too (a label on a box), but not over the selected one, which a press holds.
        if (tool == Tool.TEXT && (!held || index == null) && onPicture(at)) {
            val size = nextSize(Tool.TEXT)
            // The caret's middle where the finger was.
            return type(ImageEditOp.Text(at.x.roundToInt(), (at.y - size.toDouble() / 2).roundToInt(), "", looks.getValue(Tool.TEXT).colour, size, 0u, false),
                list.operations.size, existing = false)
        }
        if (index != null) selected = index else if (!held) selected = null
    }

    /* What a drag has made so far, in the list as one step. */
    private fun endDrag() {
        val made = live
        val drew = press is Press.Draw
        cancelled()
        if (made == null || list.operations != began) return
        val next = if (drew) list.operations + made.operation else list.operations.mapIndexed { at, op -> if (at == made.index) made.operation else op }
        if (change(next)) selected = made.index
    }

    /*
     * Everything on the picture taken into the list, before anything else changes it: the drag or the turn still held, as it is
     * (what the fingers do until they lift changes nothing more), and the text being typed.
     */
    private fun settleAll() {
        if (press != null || live != null) {
            endDrag()
            press = Press.Finished
        }
        finishTyping()
    }

    /* The gesture was the system's, or became a two-finger turn: the mark is where it was. */
    fun cancelled() {
        press = null
        line.clear()
        moved = false
        live = null
    }

    /* Two fingers turning: the selected mark by `degrees` since they came down, about its middle. */
    fun rotated(degrees: Double, unit: Double) {
        val at = selected ?: return
        val op = mark ?: return
        if (list.held != null || typing != null || press == Press.Finished) return
        if (press != null) cancelled()
        if (live == null) began = list.operations
        val (reduced, place) = alone(op, at)
        val shape = imageMarkShape(width.toUInt(), height.toUInt(), reduced, place.toUInt(), widthOf(op), MarkReach(0.0, 0.0, 0.0)) ?: return
        val x = shape.outline.sumOf { it.x } / shape.outline.size
        val y = shape.outline.sumOf { it.y } / shape.outline.size
        val angle = Math.toRadians(degrees)
        imageMarkDragged(width.toUInt(), height.toUInt(), reduced, place.toUInt(), MarkHandle.ROTATE, EditSpot(x, y - 1_000),
            EditSpot(x + sin(angle) * 1_000, y - cos(angle) * 1_000), widthOf(op), unit, false)?.let { live = Placed(at, it) }
    }

    fun rotationEnded() = endDrag()

    companion object {
        /* How far a finger may miss a stroke or a handle by, and how far outside a mark its turning handle is, in dp. */
        const val SLOP = 14.0
        const val REACH = 24.0
        const val ARM = 50.0
        /* A press that moves this little, in dp, is a tap; two taps this soon after each other (in ms) are a double one. */
        const val TAP = 6.0
        const val DOUBLE = 450L

        val FIRST_LOOKS = mapOf(Tool.REDACT to Look(0x000000u), Tool.ARROW to Look(0xE53935u), Tool.BOX to Look(0xE53935u),
            Tool.HIGHLIGHTER to Look(0xFFD60Au), Tool.TEXT to Look(0xE53935u))

        fun kind(op: ImageEditOp): Tool? = when (op) {
            is ImageEditOp.Redact -> Tool.REDACT
            is ImageEditOp.Arrow -> Tool.ARROW
            is ImageEditOp.Box -> Tool.BOX
            is ImageEditOp.Highlight -> Tool.HIGHLIGHTER
            is ImageEditOp.Text -> Tool.TEXT
            else -> null
        }

        private fun markKind(tool: Tool): MarkKind? = when (tool) {
            Tool.REDACT -> null
            Tool.ARROW -> MarkKind.ARROW
            Tool.BOX -> MarkKind.BOX
            Tool.HIGHLIGHTER -> MarkKind.HIGHLIGHT
            Tool.TEXT -> MarkKind.TEXT
        }

        /* A text as typed, as it is kept: none when it is blank, the line breaks after its last word dropped. */
        fun kept(typed: String): String? = typed.trimEnd('\n').takeIf { it.isNotBlank() }
    }
}
