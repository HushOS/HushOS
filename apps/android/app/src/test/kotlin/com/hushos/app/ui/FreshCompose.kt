package com.hushos.app.ui

import android.view.Choreographer
import androidx.compose.ui.platform.AndroidUiDispatcher
import kotlin.coroutines.ContinuationInterceptor

/*
 * Compose as a process just started has it, for a test that waits for a screen to be drawn again. Compose posts its updates
 * and frames to the main thread and posts no other until that one ran. Robolectric empties that thread between tests but keeps
 * statics: an earlier test that ended right after a state changed (any model's) leaves Compose waiting for good, and no
 * screen is ever told of a change. Run here, the lost one lets it post again.
 */
fun freshCompose() {
    val dispatcher = AndroidUiDispatcher.Main[ContinuationInterceptor]!!
    val posted = dispatcher.javaClass.getDeclaredField("dispatchCallback").apply { isAccessible = true }.get(dispatcher)
    (posted as Runnable).run()
    (posted as Choreographer.FrameCallback).doFrame(System.nanoTime())
}
