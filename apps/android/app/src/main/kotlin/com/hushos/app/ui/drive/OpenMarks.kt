package com.hushos.app.ui.drive

import android.os.Process
import android.os.SystemClock
import android.os.Trace
import android.util.Log

/*
 * How long the drive takes to show its first rows, measured on the device (docs/fast-open-design.md, section 4). The
 * time counts from the process's start, as a person feels it, and is logged once per process, under the tag
 * "HushOS.open": `adb logcat -s HushOS.open`. The same spans show in a Perfetto or Android Studio trace.
 */
object OpenMarks {
    private const val TAG = "HushOS.open"
    private const val OPEN = "Open drive"
    private const val FIRST = "First rows"
    @Volatile private var opened = false
    @Volatile private var shown = false

    /* From loadRoot's start, once per process: true for the call that began it, which alone ends it (`built`). */
    @Synchronized fun opening(): Boolean {
        if (opened) return false
        opened = true
        Trace.beginAsyncSection(OPEN, 0)
        // Ended by the first rows on screen (`firstRows`), so its length is the time to them.
        Trace.beginAsyncSection(FIRST, 0)
        Log.i(TAG, "$OPEN began ${sinceStart()} ms after start")
        return true
    }

    /* The first catalogue build ended, built, failed or cancelled; called by the loadRoot that began `opening`. */
    fun built() {
        Trace.endAsyncSection(OPEN, 0)
        Log.i(TAG, "Catalogue build ended ${sinceStart()} ms after start")
    }

    /* The screen showing first drew rows: Home's Recent or the top folder in Files. Once per process. */
    @Synchronized fun firstRows(where: String) {
        if (shown) return
        shown = true
        if (opened) Trace.endAsyncSection(FIRST, 0)
        Log.i(TAG, "$FIRST ($where) ${sinceStart()} ms after start")
    }

    private fun sinceStart() = SystemClock.uptimeMillis() - Process.getStartUptimeMillis()
}
