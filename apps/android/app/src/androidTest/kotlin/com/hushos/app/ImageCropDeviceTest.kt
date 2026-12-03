package com.hushos.app

import android.graphics.Bitmap
import android.os.SystemClock
import android.provider.Settings
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.asImageBitmap
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hushos.app.data.editor.ImageCropping
import com.hushos.app.ui.viewers.CropStage
import com.hushos.app.ui.viewers.Fit
import com.hushos.core.CropPick
import com.hushos.tokens.AlpineSpace
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/* The crop box under real touches and keys: sent through the system, which takes its own gestures out of them first. */
@RunWith(AndroidJUnit4::class)
class ImageCropDeviceTest {
    private val steps = 50
    private val test = InstrumentationRegistry.getInstrumentation()
    private val crop = ImageCropping(1600, 1200)
    private var backs = 0
    private lateinit var fit: Fit
    private var origin = Offset.Zero
    private var down = 0L

    /* The stage alone on the screen, the picture as wide as it lets it be. */
    private fun staged(body: () -> Unit) = ActivityScenario.launch(MainActivity::class.java).use { scenario ->
        val picture = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888).asImageBitmap()
        scenario.onActivity { activity ->
            activity.setContent { CropStage(crop, picture, "picture", Modifier.fillMaxSize()) }
            activity.onBackPressedDispatcher.addCallback(object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() { backs++ }
            })
        }
        settle()
        scenario.onActivity { activity ->
            val content = activity.findViewById<View>(android.R.id.content)
            val at = IntArray(2).also(content::getLocationOnScreen)
            val padding = AlpineSpace.S4.value * activity.resources.displayMetrics.density
            origin = Offset(at[0] + padding, at[1] + padding)
            fit = Fit.of(1600 to 1200, Size(content.width - 2 * padding, content.height - 2 * padding))
        }
        // A test that fails with a finger down would leave it there for the next one, and for the device.
        try { body() } finally { if (down != 0L) touch(MotionEvent.ACTION_CANCEL, 0, 0) }
    }

    private fun settle() { test.waitForIdleSync(); SystemClock.sleep(500) }

    private fun touch(action: Int, x: Int, y: Int, keys: Int = 0) {
        val now = SystemClock.uptimeMillis()
        if (action == MotionEvent.ACTION_DOWN) down = now
        val began = down
        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) down = 0
        val at = fit.toScreen(x.toDouble(), y.toDouble()) + origin
        MotionEvent.obtain(began, now, action, at.x, at.y, keys).also { event ->
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            assertTrue(test.uiAutomation.injectInputEvent(event, true))
            event.recycle()
        }
    }

    /* A finger going there as one does: from a few far steps the system guesses where it would be next. */
    private fun move(from: Pair<Int, Int>, to: Pair<Int, Int>, keys: Int = 0) {
        for (step in 1..steps) {
            touch(MotionEvent.ACTION_MOVE, from.first + (to.first - from.first) * step / steps, from.second + (to.second - from.second) * step / steps, keys)
            SystemClock.sleep(10)
        }
        settle()
    }

    private fun shift(action: Int) {
        val now = SystemClock.uptimeMillis()
        val keys = if (action == KeyEvent.ACTION_DOWN) KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON else 0
        assertTrue(test.uiAutomation.injectInputEvent(KeyEvent(now, now, action, KeyEvent.KEYCODE_SHIFT_LEFT, 0, keys), true))
        settle()
    }

    private fun shape() = crop.now.area.run { width.toDouble() / height.toDouble() }

    /* By the first move a quick finger is far from the corner it came down on: that corner is what it has all the same. */
    @Test
    fun aQuickDragHasTheCornerItCameDownOn() = staged {
        crop.pick(CropPick.SQUARE)
        settle()
        touch(MotionEvent.ACTION_DOWN, 200, 0)
        touch(MotionEvent.ACTION_MOVE, 700, 500)
        touch(MotionEvent.ACTION_UP, 700, 500)
        settle()
        // Pulled in to where the finger went, the other corner where it was; a box taken hold of inside only moves.
        val area = crop.now.area
        assertEquals(1400u to 1200u, area.left + area.width to area.top + area.height)
        assertTrue("left at ${area.left}, ${area.top}", area.left in 690u..710u && area.top in 490u..510u)
    }

    /* A full box's corners lie where the system's Back begins: from there the finger is the box's. */
    @Test
    fun aCornerAtTheScreensSideIsNotTheSystemsBack() = staged {
        assumeTrue("Back is a gesture here", Settings.Secure.getInt(test.targetContext.contentResolver, "navigation_mode", 0) == 2)
        // The left corner pulled in and down, then the right one from where that left it.
        for ((from, to) in listOf(0 to 600, 1600 to 1100)) {
            val top = crop.now.area.top.toInt()
            // On the half of it outside the picture.
            touch(MotionEvent.ACTION_DOWN, if (from == 0) -20 else 1620, top)
            move(from to top, to to top + 200)
            touch(MotionEvent.ACTION_UP, to, top + 200)
            settle()
        }
        val area = crop.now.area
        assertTrue("$area", area.left in 600u..640u && area.left + area.width in 1060u..1100u && area.top in 380u..420u)
        assertEquals(0, backs)
    }

    /* Shift's key alone, the finger still, with nothing on the screen ever tapped: held, and let go of, at once. */
    @Test
    fun shiftIsHeardInTheMiddleOfADrag() = staged {
        touch(MotionEvent.ACTION_DOWN, 1600, 1200)
        move(1600 to 1200, 1400 to 800)
        val held = shape()
        assertEquals(1400.0 / 800.0, held, 0.1)
        shift(KeyEvent.ACTION_DOWN)
        move(1400 to 800, 1400 to 400, KeyEvent.META_SHIFT_ON)
        assertEquals(held, shape(), 0.01)
        shift(KeyEvent.ACTION_UP)
        assertEquals(1400.0 / 400.0, shape(), 0.3)
        touch(MotionEvent.ACTION_UP, 1400, 400)
    }
}
