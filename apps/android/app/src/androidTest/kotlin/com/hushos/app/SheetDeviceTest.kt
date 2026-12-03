package com.hushos.app

import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hushos.app.ui.HushOSTheme
import com.hushos.app.ui.Sheet
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/*
 * A sheet pulled up to its full height, under real touches sent through the system. Its rows are pressed as the item menu's
 * are, whatever its height: a little under the screen's, at the status bar, and past it.
 */
@RunWith(AndroidJUnit4::class)
class SheetDeviceTest {
    private val test = InstrumentationRegistry.getInstrumentation()

    private fun touch(action: Int, x: Float, y: Float, down: Long) {
        val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0).apply { source = InputDevice.SOURCE_TOUCHSCREEN }
        test.uiAutomation.injectInputEvent(event, true)
        event.recycle()
    }

    private fun drag(x: Float, from: Float, to: Float) {
        val down = SystemClock.uptimeMillis()
        touch(MotionEvent.ACTION_DOWN, x, from, down)
        for (step in 1..20) { SystemClock.sleep(12); touch(MotionEvent.ACTION_MOVE, x, from + (to - from) * step / 20, down) }
        touch(MotionEvent.ACTION_UP, x, to, down)
    }

    private fun press(x: Float, y: Float) {
        val down = SystemClock.uptimeMillis()
        touch(MotionEvent.ACTION_DOWN, x, y, down)
        SystemClock.sleep(90)
        touch(MotionEvent.ACTION_UP, x, y, down)
    }

    /*
     * Fails if a sheet whose height comes within the status bar of the screen's never comes to rest: every press then only
     * catches it, and no row of the menu does anything.
     */
    @Test
    fun rowsArePressedOnceTheSheetIsAtItsFullHeight() {
        val metrics = test.targetContext.resources.displayMetrics
        val screen = metrics.heightPixels / metrics.density
        // The handle and the navigation bar take about 72 dp beside the rows: from there the sheet's top comes into the status bar.
        for (short in listOf(160, 122, 118, 104, 90, 76, -200)) {
            var pressed = 0
            var top = Float.NaN
            // Where it is, once it has stopped there (a busy device takes its time).
            fun settle() {
                var was = Float.NaN
                for (look in 1..60) { SystemClock.sleep(400); if (was == top && top < metrics.heightPixels) return; was = top }
            }
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity { activity ->
                    activity.setContent {
                        HushOSTheme {
                            Sheet(onDismissRequest = {}) {
                                Column(Modifier.onGloballyPositioned { top = it.positionInRoot().y }.verticalScroll(rememberScrollState())) {
                                    repeat(10) { Box(Modifier.fillMaxWidth().height(((screen - short) / 10).dp).clickable { pressed++ }) }
                                }
                            }
                        }
                    }
                }
                settle()
                val x = metrics.widthPixels / 2f
                drag(x, metrics.heightPixels * 0.9f, metrics.heightPixels * 0.2f)
                settle()
                for (at in listOf(0.4f, 0.6f, 0.8f)) { press(x, metrics.heightPixels * at); SystemClock.sleep(400) }
            }
            assertEquals("a sheet $short dp short of the screen, its content at $top", 3, pressed)
        }
    }
}
