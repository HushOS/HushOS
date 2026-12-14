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

    /* From loadRoot's start; once per process. */
    fun opening() {
        if (opened) return
        opened = true
        Trace.beginAsyncSection(OPEN, 0)
        Log.i(TAG, "$OPEN began ${sinceStart()} ms after start")
    }

    /* The drive's catalogue build ended, built or not. */
    fun built() {
        Trace.endAsyncSection(OPEN, 0)
        Log.i(TAG, "Catalogue build ended ${sinceStart()} ms after start")
    }

    /* A list first holds rows: the top folder's or Recent's, whichever came first. Once per process. */
    fun firstRows(where: String) {
        if (shown) return
        shown = true
        Trace.beginAsyncSection(FIRST, 0)
        Trace.endAsyncSection(FIRST, 0)
        Log.i(TAG, "$FIRST ($where) ${sinceStart()} ms after start")
    }

    private fun sinceStart() = SystemClock.uptimeMillis() - Process.getStartUptimeMillis()
}
