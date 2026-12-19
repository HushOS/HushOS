package com.hushos.app.data.platform

import android.os.SystemClock
import android.os.Trace
import android.util.Log
import java.util.concurrent.ConcurrentHashMap

/*
 * How long a new folder and an upload take to show and to land, measured on the device, as OpenMarks measures the drive's
 * first rows. Logged under the tag "HushOS.write" (`adb logcat -s HushOS.write`), each line its step, its key and the time
 * since the write began: `create:submitted`, `create:row-shown`, `create:confirmed`; `upload:queued`, `upload:row-shown`,
 * `upload:begin`, `upload:completed`. The same spans ("Create folder", "Upload") show in a Perfetto or Android Studio trace.
 * Times are counted in this process: an upload whose job runs after the app's process ended logs its steps without one.
 */
object WriteMarks {
    private const val TAG = "HushOS.write"
    const val CREATE = "create"
    const val UPLOAD = "upload"
    private val spans = mapOf(CREATE to "Create folder", UPLOAD to "Upload")
    private val began = ConcurrentHashMap<String, Long>()
    private val shown = ConcurrentHashMap.newKeySet<String>()

    /* A write begins: `create:submitted` or `upload:queued`. */
    fun began(kind: String, key: String) {
        began[key] = SystemClock.uptimeMillis()
        runCatching { Trace.beginAsyncSection(spans.getValue(kind), key.hashCode()) }
        Log.i(TAG, "$kind:${if (kind == CREATE) "submitted" else "queued"} $key")
    }

    fun mark(kind: String, step: String, key: String) {
        Log.i(TAG, "$kind:$step $key${since(key)}")
    }

    /* `row-shown`, once per write: said by the row itself when it is drawn on screen, never by the state that holds it. */
    fun rowShown(kind: String, key: String) {
        if (shown.add(key)) mark(kind, "row-shown", key)
    }

    /*
     * The write's last step: its span ends with it, once, whichever of the places that see an end gets there first.
     * `always`: said even when this process never saw it begin (a job run after the app's process ended).
     */
    fun ended(kind: String, step: String, key: String, always: Boolean = false) {
        val at = began.remove(key)
        if (at == null && !always) return
        if (at != null) runCatching { Trace.endAsyncSection(spans.getValue(kind), key.hashCode()) }
        Log.i(TAG, "$kind:$step $key" + (at?.let { " +${SystemClock.uptimeMillis() - it} ms" } ?: ""))
    }

    /* A pending row is gone: its `row-shown` may be said again only for a new row (the row outlives the write's span). */
    fun rowRetired(key: String) {
        shown.remove(key)
    }

    /* Tests: whether a write's span is still open. */
    internal fun isOpen(key: String): Boolean = began.containsKey(key)

    private fun since(key: String) = began[key]?.let { " +${SystemClock.uptimeMillis() - it} ms" } ?: ""
}
