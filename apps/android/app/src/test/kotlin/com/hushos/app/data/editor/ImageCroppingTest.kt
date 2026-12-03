package com.hushos.app.data.editor

import com.hushos.core.CropPick
import com.hushos.core.ImageEditOp
import com.hushos.core.MarkHandle
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * Choosing a crop on the phone (ImageCropping), by the table every client is held to (e2e/fixtures/images/edit/crop.json): a run
 * from Crop's opening, a step at a time as the screen calls it. The rules themselves are the core's own tests.
 */
class ImageCroppingTest {
    private val picks = mapOf("free" to CropPick.FREE, "square" to CropPick.SQUARE, "4:3" to CropPick.FOUR_THREE, "3:2" to CropPick.THREE_TWO,
        "16:9" to CropPick.SIXTEEN_NINE, "custom" to CropPick.CUSTOM)

    private fun ImageCropping.box() = now.area.run { listOf(left, top, width, height).map { it.toInt() } }
    private fun JSONArray.ints() = (0 until length()).map(::getInt)

    @Test fun aCropGoesStepByStepAsTheTableSays() {
        val rows = JSONObject(File("../../../e2e/fixtures/images/edit/crop.json").readText()).getJSONArray("runs")
        assertTrue(rows.length() >= 13)
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            val crop = ImageCropping(row.getInt("width"), row.getInt("height"))
            val steps = row.getJSONArray("steps")
            for (j in 0 until steps.length()) {
                val step = steps.getJSONObject(j)
                val fields = step.optJSONArray("fields")
                val what = step.getString("do")
                when (what) {
                    "pick" -> crop.pick(picks.getValue(step.getString("pick")))
                    "type" -> crop.type(fields!!.getString(0), fields.getString(1))
                    "swap" -> crop.swap()
                    "shift" -> crop.shift(step.getBoolean("down"))
                    "grab" -> step.getJSONArray("at").let { crop.grab(MarkHandle.SOUTH_EAST, it.getDouble(0), it.getDouble(1)) }
                    "drag" -> step.getJSONArray("to").let { crop.drag(it.getDouble(0), it.getDouble(1)) }
                    "release" -> crop.release()
                }
                val at = "${row.getString("name")}: $step"
                step.optJSONArray("box")?.let { assertEquals(at, it.ints(), crop.box()) }
                fields?.let { assertEquals(at, it.getString(0) to it.getString(1), crop.now.across to crop.now.down) }
                if (what !in listOf("grab", "drag", "release")) {
                    val wrong = step.optJSONArray("wrong")?.let { it.getBoolean(0) to it.getBoolean(1) } ?: (false to false)
                    assertEquals(at, wrong, crop.now.acrossWrong to crop.now.downWrong)
                }
            }
        }
    }

    /* The whole picture is no crop; any other box is one, as it is. */
    @Test fun theWholePictureIsNoCrop() {
        val crop = ImageCropping(400, 300)
        assertNull(crop.operation)
        crop.pick(CropPick.SQUARE)
        assertEquals(ImageEditOp.Crop(50u, 0u, 300u, 300u), crop.operation)
        crop.pick(CropPick.FOUR_THREE)
        assertNull(crop.operation)
    }

    /* Shift already down when a ratio is let go of for Free: the next drag keeps the shape. */
    @Test fun shiftHeldThroughARatioHoldsTheFreeBoxAfterIt() {
        val crop = ImageCropping(400, 300)
        crop.shift(true)
        crop.pick(CropPick.SQUARE)
        crop.pick(CropPick.FREE)
        crop.grab(MarkHandle.SOUTH_EAST, 350.0, 300.0)
        crop.drag(250.0, 200.0)
        assertEquals(listOf(50, 0, 200, 200), crop.box())
        crop.drag(250.0, 300.0)
        assertEquals(listOf(50, 0, 250, 250), crop.box())
        crop.shift(false)
        assertEquals(listOf(50, 0, 200, 300), crop.box())
    }
}
