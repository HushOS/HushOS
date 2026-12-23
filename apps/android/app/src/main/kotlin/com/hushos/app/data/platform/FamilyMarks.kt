package com.hushos.app.data.platform

import android.os.SystemClock
import android.os.Trace
import android.util.Log
import java.util.concurrent.atomic.AtomicInteger

/*
 * How long a family folder takes, measured on the device (docs/family-fast-open-design.md, section 5), as OpenMarks measures
 * the drive's first rows: `Family rows`, from a family folder's screen to its rows handed to it; `Build family index`, one
 * folder's feed read from the start and opened; `Check family`, one family's check. Logged under the tag "HushOS.family"
 * (`adb logcat -s HushOS.family`), and the same spans show in a Perfetto or Android Studio trace. They say how many and how
 * it ended, never which family or folder.
 */
object FamilyMarks {
    private const val TAG = "HushOS.family"
    private const val ROWS = "Family rows"
    const val INDEX = "Build family index"
    const val CHECK = "Check family"

    /* How an opened folder's span ends: its rows were in memory as it opened, they came, or it was left before they did. */
    private enum class Ending { HELD, CAME, LEFT }

    /* A span under way: its cookie tells it from another of the same name. */
    class Mark internal constructor(private val name: String) {
        private val cookie = cookies.incrementAndGet()
        private val began = SystemClock.uptimeMillis()

        init { runCatching { Trace.beginAsyncSection(name, cookie) } }

        fun end(how: String) {
            runCatching { Trace.endAsyncSection(name, cookie) }
            Log.i(TAG, "$name: $how, ${SystemClock.uptimeMillis() - began} ms")
        }
    }

    private val cookies = AtomicInteger()
    /* The folders on screen that have no rows yet: a folder is opened once, however often its screen says so. */
    private val open = HashMap<String, Mark>()

    /* `body` timed as `name`; `how` says how it ended, from what it came to. Thrown: said as such. */
    fun <T> timed(name: String, how: (T) -> String, body: () -> T): T {
        val mark = Mark(name)
        var said = "failed"
        try {
            return body().also { said = how(it) }
        } finally {
            mark.end(said)
        }
    }

    /* A family folder's screen appeared, with `rows` items where they are in memory already. */
    @Synchronized fun opened(folder: String, rows: Int?) {
        val id = folder.lowercase()
        if (id in open) return
        open[id] = Mark(ROWS)
        if (rows != null) end(id, Ending.HELD, rows)
    }

    /* The folder's rows are in: none is an answer too, for an empty folder. */
    @Synchronized fun shown(folder: String, rows: Int) = end(folder.lowercase(), Ending.CAME, rows)

    @Synchronized fun left(folder: String) = end(folder.lowercase(), Ending.LEFT, 0)

    private fun end(id: String, ending: Ending, rows: Int) {
        open.remove(id)?.end("${ending.name.lowercase()}, $rows rows")
    }
}
