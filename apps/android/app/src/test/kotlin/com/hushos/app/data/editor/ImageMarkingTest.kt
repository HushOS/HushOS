package com.hushos.app.data.editor

import com.hushos.core.EditPoint
import com.hushos.core.ImageEditOp
import com.hushos.core.MarkOrder
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/* The shared table's operations (e2e/fixtures/images/edit) as the core's. */
object EditFixtures {
    fun ops(list: JSONArray): List<ImageEditOp> = (0 until list.length()).map { op(list.getJSONObject(it)) }

    fun op(op: JSONObject): ImageEditOp {
        fun u(name: String) = op.getInt(name).toUInt()
        return when (op.getString("op")) {
            "crop" -> ImageEditOp.Crop(u("left"), u("top"), u("width"), u("height"))
            "rotate" -> ImageEditOp.Rotate(u("turns"))
            "flip" -> ImageEditOp.Flip(op.getString("direction") == "horizontal")
            "resize" -> ImageEditOp.Resize(u("width"), u("height"))
            "redact" -> ImageEditOp.Redact(u("left"), u("top"), u("width"), u("height"), u("colour"))
            "box" -> ImageEditOp.Box(op.getInt("left"), op.getInt("top"), u("width"), u("height"), u("colour"), u("stroke"), u("angle"))
            "arrow" -> ImageEditOp.Arrow(op.getInt("x1"), op.getInt("y1"), op.getInt("x2"), op.getInt("y2"), u("colour"), u("stroke"))
            "highlight" -> ImageEditOp.Highlight(op.getJSONArray("points").let { points ->
                (0 until points.length()).map { EditPoint(points.getJSONArray(it).getInt(0), points.getJSONArray(it).getInt(1)) }
            }, u("colour"), u("stroke"), u("angle"))
            "text" -> ImageEditOp.Text(op.getInt("x"), op.getInt("y"), op.getString("text"), u("colour"), u("size"), u("angle"), op.getBoolean("mirrored"))
            else -> error(op.toString())
        }
    }
}

/*
 * Marks on the phone as things to take hold of (ImageMarking): what a finger does to the list, what is typed and kept, and that
 * a drag or a slider is one step of Undo. Where a mark is and what a drag makes of it are the core's own tests (image_marks.rs);
 * how it is drawn is ImageEditDeviceTest's.
 */
class ImageMarkingTest {
    private val red = 0xE53935u
    private val box = ImageEditOp.Box(40, 40, 60u, 40u, red, 4u, 0u)

    /* Half as wide as it is tall, each letter: a font nobody has. */
    private fun marking(vararg operations: ImageEditOp) =
        ImageMarking(400, 300) { op -> op.text.split('\n').maxOf { it.length } * op.size.toDouble() / 2 }.also { marking -> operations.forEach(marking::add) }

    private fun at(x: Number, y: Number) = ImageMarking.Spot(x.toDouble(), y.toDouble())

    private fun ImageMarking.drag(from: ImageMarking.Spot, to: ImageMarking.Spot, steps: Int = 10) {
        pressed(from, 1.0)
        for (step in 1..steps) dragged(at(from.x + (to.x - from.x) * step / steps, from.y + (to.y - from.y) * step / steps), 1.0)
        released(1.0)
    }

    private fun ImageMarking.tap(x: Number, y: Number, now: Long = 0) {
        pressed(at(x, y), 1.0)
        released(1.0, now)
    }

    /* A drag is one step of Undo however many moves it took, and the mark keeps its place under a later turn. */
    @Test fun aDragMovesAMarkInItsPlaceAndUndoesWhole() {
        val turn = ImageEditOp.Rotate(1u)
        val marking = marking(box, turn)
        // 400 x 300 turned is 300 x 400: the box's left side, at (40, 60), is at (240, 40).
        marking.drag(at(240, 42), at(200, 72))
        val moved = box.copy(left = 70, top = 80)
        assertEquals(listOf(moved, turn), marking.list.operations)
        assertEquals(0, marking.selected)
        assertNull(marking.live)
        marking.undo()
        assertEquals(listOf(box, turn), marking.list.operations)
        assertEquals(0, marking.selected)
        marking.redo()
        assertEquals(listOf(moved, turn), marking.list.operations)
    }

    /* A tool draws over what is there; what it drew is selected and moves at once; a tap elsewhere picks or lets go. */
    @Test fun aToolDrawsOverOtherMarksAndATapPicks() {
        val marking = marking(ImageEditOp.Redact(20u, 20u, 100u, 100u, 0u))
        marking.choose(ImageMarking.Tool.BOX)
        marking.drag(at(60, 60), at(200, 160))
        assertEquals(2, marking.list.operations.size)
        assertEquals(1, marking.selected)
        // Its side, with the tool still chosen: it moves, and no third mark is drawn.
        marking.drag(at(200, 135), at(230, 135))
        assertEquals(2, marking.list.operations.size)
        assertEquals(90, (marking.list.operations[1] as ImageEditOp.Box).left)
        marking.tap(25, 25)
        assertEquals(0, marking.selected)
        marking.tap(350, 250)
        assertNull(marking.selected)
        assertEquals(2, marking.list.operations.size)
    }

    /*
     * Text is typed on the picture: counted as unsaved at once, every line break one kind, kept when finished, gone when blank
     * or emptied; a double tap opens it again. Fails if a save, a close or another tool loses what was typed.
     */
    @Test fun aTextIsTypedOnThePictureAndNeverLostOrLeftBlank() {
        val marking = marking()
        marking.choose(ImageMarking.Tool.TEXT)
        marking.tap(100, 100)
        assertTrue(marking.typing != null && marking.operations.isEmpty())
        marking.typed("One\r\ntwo\u0007\n\n")
        val kept = ImageEditOp.Text(100, 92, "One\ntwo", red, 17u, 0u, false)
        assertEquals(listOf(kept), marking.operations)
        // A save takes it as it is, and then nothing changes the list.
        assertEquals(PictureEdit(listOf(kept)), marking.hold())
        marking.editText(0)
        assertNull(marking.typing)
        marking.release()
        // The first tap with no tool picks it, the second opens it.
        marking.choose(null)
        marking.tap(105, 98, now = 1_000)
        assertEquals(0, marking.selected)
        assertNull(marking.typing)
        marking.tap(105, 98, now = 1_200)
        assertEquals("One\ntwo", marking.typing?.operation?.text)
        marking.typed("  \n ")
        marking.choose(ImageMarking.Tool.ARROW)
        assertEquals(emptyList<ImageEditOp>(), marking.list.operations)
        marking.undo()
        assertEquals(listOf(kept), marking.list.operations)
    }

    /*
     * The bar is there while a text is typed: what it does is done to the text as typed so far. Fails if a Delete or a colour
     * leaves the text being typed pointing at a place in the list that is another's, or past its end.
     */
    @Test fun whatTheBarDoesWhileTypingIsDoneToTheText() {
        val marking = marking(box)
        marking.choose(ImageMarking.Tool.TEXT)
        marking.tap(100, 200)
        marking.typed("Hello")
        marking.recolour(0x0071E3u)
        val text = marking.list.operations.last() as ImageEditOp.Text
        assertEquals("Hello" to 0x0071E3u, text.text to text.colour)
        assertNull(marking.typing)
        // Under the box now, whose place the text's would be once it is deleted.
        marking.go(MarkOrder.BACK)
        marking.editText(0)
        marking.typed("Hello there")
        marking.delete()
        marking.finishTyping()
        assertEquals(listOf(box), marking.list.operations)
    }

    /* Full at 500 characters: one more in the middle isn't taken, rather than the last one lost for it. */
    @Test fun aFullTextTakesNoMore() {
        val marking = marking()
        marking.choose(ImageMarking.Tool.TEXT)
        marking.tap(100, 100)
        val full = "ab".repeat(250)
        marking.typed(full)
        marking.typed("X$full")
        assertEquals(full, marking.typing?.operation?.text)
        marking.typed(full.dropLast(3))
        assertEquals(497, marking.typing?.operation?.text?.length)
        // Nearly full: what there is room for of a paste at the front, and all that was there.
        val nearly = "ab".repeat(249) + "z"
        marking.typed(nearly)
        marking.typed("0123456789$nearly")
        assertEquals("0$nearly", marking.typing?.operation?.text)
    }

    /* A slider or a colour dragged is one step; picked at again, another. And the next mark of the tool looks the same. */
    @Test fun aColourDragIsOneStepAndTheToolKeepsIt() {
        val marking = marking()
        marking.choose(ImageMarking.Tool.HIGHLIGHTER)
        marking.drag(at(50, 150), at(250, 150))
        marking.beginRun()
        for (colour in listOf(0x111111u, 0x7C5CBFu)) marking.recolour(colour)
        marking.beginRun()
        marking.resize(40u)
        assertEquals(0x7C5CBFu to 40u, marking.colour to marking.markSize)
        marking.undo()
        assertEquals(0x7C5CBFu to 10u, marking.colour to marking.markSize)
        marking.undo()
        assertEquals(0xFFD60Au, marking.colour)
        marking.redo()
        marking.redo()
        marking.select(null)
        marking.drag(at(50, 250), at(250, 250))
        assertEquals(2, marking.list.operations.size)
        assertEquals(0x7C5CBFu to 40u, marking.colour to marking.markSize)
    }

    /*
     * A frame of a drag asks the core where the picture lies once for the whole drag, whatever else is drawn on it: each call hands
     * a list over, and one with long strokes in it is a lot to copy at every frame. And what it says is what the whole list does.
     */
    @Test fun aDragAsksForTheWayToThePictureOnce() {
        val stroke = ImageEditOp.Highlight(List(5_000) { com.hushos.core.EditPoint(it % 300, it % 200) }, 0u, 4u, 0u)
        val list = listOf(stroke, ImageEditOp.Crop(10u, 20u, 300u, 240u), box, ImageEditOp.Rotate(1u), stroke, ImageEditOp.Resize(120u, 150u))
        val marking = marking(*list.toTypedArray())
        for ((index, op) in list.withIndex()) if (op.isMark)
            assertEquals(com.hushos.core.imageMarkMap(marking.width.toUInt(), marking.height.toUInt(), list, index.toUInt()), marking.map(index))
        assertEquals(120 to 150, marking.size)
        marking.select(2)
        val on = marking.shape(2, 1.0, handles = false)!!.outline
        val from = ImageMarking.Spot((on[0].x + on[1].x) / 2, (on[0].y + on[1].y) / 2)
        val asked = marking.geometryAsked
        marking.pressed(from, 1.0)
        for (step in 1..30) {
            marking.dragged(ImageMarking.Spot(from.x + step, from.y + step), 1.0)
            marking.map(2)
            marking.size
        }
        assertTrue(marking.live != null)
        assertEquals(asked, marking.geometryAsked)
    }

    /* Nothing a finger, a menu or TalkBack does changes the list while a question about it is open. */
    @Test fun aQuestionHoldsTheListAgainstEveryWayOfChangingIt() {
        val marking = marking(box, ImageEditOp.Redact(200u, 200u, 30u, 30u, 0u))
        marking.select(0)
        val asked = marking.hold()
        marking.drag(at(40, 60), at(90, 90))
        marking.delete()
        marking.duplicate(1.0)
        marking.go(MarkOrder.FRONT)
        marking.turn(15)
        marking.nudge(5.0, 5.0, 1.0)
        marking.recolour(0u)
        marking.undo()
        marking.rotated(40.0, 1.0)
        marking.rotationEnded()
        assertEquals(asked.operations, marking.list.operations)
        marking.release()
        marking.delete()
        assertEquals(1, marking.list.operations.size)
    }

    /*
     * A mark under a redaction is never drawn over it: until what is under and over it is there, the finished picture stays,
     * whatever is done to the mark. Only marks the picture hasn't got yet, over all it has, go on top, in their order.
     */
    @Test fun nothingIsDrawnOverARedactionItIsUnder() {
        val words = ImageEditOp.Text(40, 100, "Number 14", red, 20u, 0u, false)
        val redact = ImageEditOp.Redact(60u, 90u, 60u, 40u, 0u)
        val marking = marking(words, redact)
        val finished = marking.list.operations
        fun now(ready: Boolean = false, previewed: List<ImageEditOp> = finished) = marking.drawn(previewed) { _, _ -> ready }
        val still = ImageMarking.Drawn.Finished(emptyList())
        // Its visible end dragged, then typed in: the picture as it was, until its layers are there.
        marking.pressed(at(45, 110), 1.0)
        marking.dragged(at(45, 60), 1.0)
        assertEquals(0, marking.floating?.index)
        assertEquals(still, now())
        assertEquals(ImageMarking.Drawn.Layered(0), now(ready = true))
        marking.released(1.0)
        assertEquals(still, now())
        marking.editText(0)
        marking.typed("Number 14 Lane")
        assertEquals(still, now())
        assertEquals(ImageMarking.Drawn.Layered(0), now(ready = true))
        marking.finishTyping()
        // New ones go on top of all the picture has, one after another, and a redaction among them in its place.
        val before = marking.list.operations
        marking.choose(ImageMarking.Tool.BOX)
        marking.drag(at(200, 200), at(260, 240))
        assertEquals(ImageMarking.Drawn.Finished(listOf(2)), now(previewed = before))
        marking.choose(ImageMarking.Tool.REDACT)
        marking.pressed(at(300, 200), 1.0)
        marking.dragged(at(340, 240), 1.0)
        assertEquals(ImageMarking.Drawn.Finished(listOf(2, 3)), now(previewed = before))
        marking.released(1.0)
        // Not over a picture that shows another list, or another size of it.
        assertEquals(still, now(previewed = listOf(redact)))
        marking.add(ImageEditOp.Rotate(1u))
        assertEquals(still, now(previewed = before))
    }

    /*
     * A drag still held is taken into the list before anything else changes it, and changes nothing more until the finger lifts.
     * Fails (or crashes) if a drag let go after an Undo or a Delete is written over the place it was taken from.
     */
    @Test fun whatAFingerHoldsIsSettledBeforeTheListChanges() {
        val moved = box.copy(left = 70, top = 70)
        val other = ImageEditOp.Box(200, 200, 60u, 40u, red, 4u, 0u)
        val changes: List<Pair<String, (ImageMarking) -> Unit>> = listOf(
            "undo" to { it.undo() }, "redo" to { it.redo() }, "delete" to { it.delete() }, "another" to { it.choose(ImageMarking.Tool.ARROW) },
            "turn" to { it.add(ImageEditOp.Rotate(1u)) }, "copy" to { it.duplicate(1.0) }, "order" to { it.go(MarkOrder.BACK) },
            "colour" to { it.pick(0u) }, "size" to { it.resize(9u) }, "nudge" to { it.nudge(5.0, 0.0, 1.0) }, "question" to { it.hold(); it.release() },
        )
        val after = mapOf(
            "undo" to listOf(other, box), "redo" to listOf(other, moved), "delete" to listOf(other), "another" to listOf(other, moved),
            "turn" to listOf(other, moved, ImageEditOp.Rotate(1u)), "copy" to listOf(other, moved, moved.copy(left = 90, top = 90)), "order" to listOf(moved, other),
            "colour" to listOf(other, moved.copy(colour = 0u)), "size" to listOf(other, moved.copy(stroke = 9u)), "nudge" to listOf(other, moved.copy(left = 75)),
            "question" to listOf(other, moved),
        )
        for ((name, change) in changes) {
            val marking = marking(other, box)
            marking.select(1)
            marking.pressed(at(40, 60), 1.0)
            marking.dragged(at(70, 90), 1.0)
            change(marking)
            assertNull(name, marking.live)
            marking.dragged(at(120, 140), 1.0)
            marking.released(1.0)
            assertEquals(name, after[name], marking.list.operations)
            // Two fingers turning it, the same.
            val turning = marking(other, box)
            turning.select(1)
            turning.rotated(30.0, 1.0)
            turning.delete()
            turning.rotated(60.0, 1.0)
            turning.rotationEnded()
            assertEquals(name, listOf(other), turning.list.operations)
            // And the next finger is a new one.
            turning.tap(200, 220)
            assertEquals(0, turning.selected)
        }
    }

    /* Each colour picked is a step of its own, apart from a size before it, a colour typed after it and another mark's. */
    @Test fun eachColourIsItsOwnStep() {
        val other = ImageEditOp.Box(200, 200, 60u, 40u, red, 4u, 0u)
        val marking = marking(other, box)
        marking.select(1)
        marking.beginRun()
        marking.resize(9u)
        marking.pick(0x0071E3u)
        marking.recolour(0x7C5CBFu)
        marking.recolour(0x7C5CC0u)
        marking.select(0)
        marking.recolour(0u)
        fun looks() = marking.list.operations.map { (it as ImageEditOp.Box).let { box -> box.colour to box.stroke } }
        assertEquals(listOf(0u to 4u, 0x7C5CC0u to 9u), looks())
        marking.undo()
        assertEquals(listOf(red to 4u, 0x7C5CC0u to 9u), looks())
        marking.undo()
        assertEquals(listOf(red to 4u, 0x0071E3u to 9u), looks())
        marking.undo()
        assertEquals(listOf(red to 4u, red to 9u), looks())
        marking.undo()
        assertEquals(listOf(red to 4u, red to 4u), looks())
    }

    /* A new mark starts on the picture: a press in the margin beside it draws and types nothing, and still takes a handle there. */
    @Test fun aNewMarkStartsOnThePicture() {
        for (tool in ImageMarking.Tool.entries) {
            val marking = marking()
            marking.choose(tool)
            for ((x, y) in listOf(-5 to 100, 405 to 100, 100 to -5, 100 to 305)) {
                marking.tap(x, y)
                assertNull("$tool", marking.typing)
                marking.drag(at(x, y), at(200, 150))
                assertEquals("$tool", emptyList<ImageEditOp>(), marking.list.operations)
            }
        }
        val atEdge = marking(ImageEditOp.Box(340, 100, 60u, 40u, red, 4u, 0u))
        atEdge.select(0)
        atEdge.choose(ImageMarking.Tool.BOX)
        atEdge.select(0)
        // Its right edge's handle, by a finger beside the picture.
        atEdge.drag(at(404, 120), at(384, 120))
        assertEquals(listOf(ImageEditOp.Box(340, 100, 44u, 40u, red, 4u, 0u)), atEdge.list.operations)
    }

    /* Undo of a new order leaves the mark that was moved selected, never the one now in its place, so Delete takes the right one. */
    @Test fun undoFollowsTheSelectedMark() {
        val other = ImageEditOp.Box(200, 200, 60u, 40u, red, 4u, 0u)
        val marking = marking(box, other)
        marking.select(0)
        marking.go(MarkOrder.FRONT)
        assertEquals(1, marking.selected)
        marking.undo()
        assertEquals(0, marking.selected)
        marking.redo()
        assertEquals(1, marking.selected)
        marking.undo()
        marking.delete()
        assertEquals(listOf(other), marking.list.operations)
        marking.undo()
        // A copy of the other, undone: the copy was selected and is gone, and nothing stands in for it.
        marking.select(1)
        marking.duplicate(1.0)
        marking.undo()
        assertNull(marking.selected)
        // Two exactly alike: neither can be told from the other.
        val twins = EditList(listOf(box, other, box))
        assertNull(twins.stillSelected(0, listOf(box, box, other)))
        assertEquals(1, twins.stillSelected(1, listOf(box, other.copy(left = 9), box)))
    }

    /* With Text picked a drag is no tap: only a tap starts a text and brings the keyboard up. */
    @Test fun onlyATapStartsAText() {
        val marking = marking()
        marking.choose(ImageMarking.Tool.TEXT)
        marking.drag(at(50, 50), at(200, 150))
        assertNull(marking.typing)
        marking.tap(50, 50)
        assertEquals(0, marking.typing?.index)
    }

    /* A stage taken away in the middle of a drag: the next finger is a new one, and nothing of the last is kept. */
    @Test fun aGestureTheScreenLeftIsForgotten() {
        val marking = marking(box)
        marking.select(0)
        marking.pressed(at(40, 60), 1.0)
        marking.dragged(at(90, 90), 1.0)
        marking.cancelled()
        assertNull(marking.live)
        marking.tap(300, 250)
        assertEquals(listOf(box), marking.list.operations)
        assertNull(marking.selected)
    }

    /* Every mark's outline from one call to the core for a list, however often the screen draws: and one call more once it changes. */
    @Test fun theOutlinesAreAskedForOnceAList() {
        val marking = marking(box, ImageEditOp.Rotate(1u), ImageEditOp.Text(10, 10, "Hi", red, 20u, 0u, false))
        val outlines = marking.outlines
        assertEquals(listOf(0, 2), outlines.map { it.index.toInt() })
        for (each in outlines) assertEquals(marking.shape(each.index.toInt(), 1.0, handles = false)!!.outline, each.outline)
        repeat(5) { assertTrue(outlines === marking.outlines) }
        marking.select(0)
        marking.nudge(5.0, 0.0, 1.0)
        assertTrue(outlines !== marking.outlines)
        assertEquals(marking.shape(0, 1.0, handles = false)!!.outline, marking.outlines[0].outline)
    }
}
