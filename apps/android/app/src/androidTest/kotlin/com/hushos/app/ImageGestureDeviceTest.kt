package com.hushos.app

import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hushos.app.data.editor.ImageMarking
import com.hushos.app.ui.viewers.Fit
import com.hushos.app.ui.viewers.markGestures
import com.hushos.core.ImageEditOp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

/*
 * The editor's gestures on a real view (ImageStage's `markGestures`). The marking outlives the screen, so a screen taken away
 * with a finger down (a rebuild, Crop opened) must leave nothing of that gesture for the next one.
 */
@RunWith(AndroidJUnit4::class)
class ImageGestureDeviceTest {
    private val box = ImageEditOp.Box(40, 40, 60u, 40u, 0xE53935u, 4u, 0u)

    @Test
    fun aGestureTheScreenIsTakenFromIsForgotten() {
        val marking = ImageMarking(400, 300) { 0.0 }
        marking.add(box)
        marking.select(0)
        var shown by mutableStateOf(true)
        val test = InstrumentationRegistry.getInstrumentation()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var view: View
            scenario.onActivity { activity ->
                activity.setContent {
                    if (shown) Box(Modifier.fillMaxSize().markGestures(marking, { true }, { Fit(0f, 0f, 400f, 300f, 1f) }, { 1.0 }))
                }
                view = activity.window.decorView
            }
            fun settle() { test.waitForIdleSync(); SystemClock.sleep(150) }
            var down = 0L
            fun touch(action: Int, x: Float, y: Float) {
                scenario.onActivity {
                    val now = SystemClock.uptimeMillis()
                    if (action == MotionEvent.ACTION_DOWN) down = now
                    MotionEvent.obtain(down, now, action, x, y, 0).also { event -> view.dispatchTouchEvent(event); event.recycle() }
                }
                settle()
            }
            settle()
            // Its left side, dragged.
            touch(MotionEvent.ACTION_DOWN, 40f, 60f)
            touch(MotionEvent.ACTION_MOVE, 80f, 90f)
            touch(MotionEvent.ACTION_MOVE, 120f, 120f)
            assertNotNull(marking.live)
            scenario.onActivity { shown = false }
            settle()
            assertNull(marking.live)
            touch(MotionEvent.ACTION_UP, 120f, 120f)
            scenario.onActivity { shown = true }
            settle()
            // The next finger, beside it: it lets go of the mark, which is where it was.
            touch(MotionEvent.ACTION_DOWN, 300f, 250f)
            touch(MotionEvent.ACTION_UP, 300f, 250f)
            assertEquals(listOf(box), marking.list.operations)
            assertNull(marking.selected)
        }
    }
}
