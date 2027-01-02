package com.hushos.app.ui.drive

import android.net.Uri
import com.hushos.app.data.drive.CopyUse
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.sentBy
import com.hushos.core.nameCanRun

/*
 * A file on its way out of HushOS: the name, the version and where it came from of what really goes, never of the row that was
 * tapped. `byLink`: somebody sent it through a link; null where that was never written down (kept by an earlier version of the
 * app), which is asked about as if they had. Whatever hands a file to another app goes through AddLinksModel.handOver with one.
 */
data class Leaving(val name: String, val mime: String?, val id: String?, val version: String?, val byLink: Boolean?) {
    /* A stranger may have sent it, and it can run on a computer. */
    val asks: Boolean get() = byLink != false && nameCanRun(name)

    /* What a yes is for: renamed, or in another version, it is another file. */
    internal val key: String get() = "$id@$version/$name"
}

/* As its row has it, or an earlier version of it. */
fun Opened.leaving(version: String? = node.currentVersion?.id) = Leaving(name, mimeOf(this), id, version, sentBy != null)

/* As it was kept. */
fun Offline.Entry.leaving() = Leaving(name, mimeFor(name, mime), id, versionId, byLink)

/*
 * A copy ready for another app, the row it was made from, which may be newer than the one tapped, and what it goes as. `version`: the
 * earlier one it is of, as it was read, which may be newer than the list it was picked from. Whoever asked for it lets go of it (`use`).
 */
data class Fetched(val uri: Uri, val row: Opened, val file: Leaving, val version: com.hushos.app.data.drive.VersionListView? = null,
    private val copy: CopyUse? = null) : AutoCloseable { override fun close() { copy?.close() } }

/* A kept file's copy, or that of one behind a link, ready for another app or the reader: whoever asked for it lets go of it. */
class KeptCopyFile(val uri: Uri, private val copy: CopyUse) : AutoCloseable { override fun close() = copy.close() }
