package com.hushos.app.data.photos

import com.hushos.app.data.transfers.FileLocalSource
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.RunControl
import com.hushos.core.photoLeftOut
import com.hushos.core.photoRead
import com.hushos.core.toolWatchdogMillis
import java.io.File

/* Whether a file on its way up won't be among the photos: a picture without a date taken, in no format a camera writes. */
internal fun leftOutOfPhotos(file: File, name: String, mime: String?): Boolean {
    val control = RunControl(toolWatchdogMillis(), null)
    return try {
        photoLeftOut(name, mime, photoRead(name, mime, FileLocalSource(file), control))
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        false
    } finally {
        control.finish()
    }
}
