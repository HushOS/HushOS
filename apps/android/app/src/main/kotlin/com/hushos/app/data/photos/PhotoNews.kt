package com.hushos.app.data.photos

import com.hushos.app.data.vault.Opened

/*
 * What changed in this account's own drive since the photos were last looked at: its files by id, or all of it. A folder that
 * was moved, put in the Trash, brought back or deleted says something of everything below it, so then it is all of it. Held by
 * the vault, and told by its rows (NodeCache). Any thread may tell.
 */
internal class PhotoNews {
    class Changed(val all: Boolean, val files: List<String>)
    private class Place(val parent: String?, val trashed: Boolean)

    private var all = false
    private var files = HashSet<String>()
    /* Folders whose row was dropped to be read again, and where each was. */
    private val away = HashMap<String, Place>()
    private var wake: (() -> Unit)? = null

    /* `wake` is asked for once there is news where there was none. Null: nobody keeps the photos, and nothing is noted. */
    fun listen(wake: (() -> Unit)?) {
        synchronized(this) {
            this.wake = wake
            files = HashSet()
            away.clear()
        }
        everything()
    }

    /* A row came, or was dropped; `gone`: because the server says it is. */
    fun row(id: String, was: Opened?, now: Opened?, gone: Boolean) {
        val folder = (now ?: was)?.isFolder
        val moved = synchronized(this) {
            if (wake == null) return
            // Dropped before it was called gone.
            if (folder == null) gone && away.remove(id) != null
            else if (folder == true) {
                val before = away.remove(id) ?: was?.place()
                if (now == null && !gone) before?.let { away[id] = it }
                // A new name says nothing of what is inside.
                gone || now != null && now.place().let { before == null || before.parent != it.parent || before.trashed != it.trashed }
            } else false
        }
        if (moved) everything() else if (folder != true) file(id)
    }

    private fun Opened.place() = Place(node.parentId, node.trashedAt != null)

    private fun file(id: String) {
        synchronized(this) {
            if (all || !files.add(id) || files.size > 1) return
            wake
        }?.invoke()
    }

    fun everything() {
        synchronized(this) {
            all = true
            files = HashSet()
            wake
        }?.invoke()
    }

    /* Nothing changed here, but the server was reached. */
    fun nudge() { synchronized(this) { wake }?.invoke() }

    fun take(): Changed = synchronized(this) {
        Changed(all, files.toList()).also {
            all = false
            files = HashSet()
        }
    }
}
