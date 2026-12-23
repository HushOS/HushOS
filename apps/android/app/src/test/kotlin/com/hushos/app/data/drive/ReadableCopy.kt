package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.vault.Opened
import java.io.File

/* A file kept as versions before the sealed store kept it: readable, in its version's folder, and on whichever list counts. */
fun keepReadable(context: Context, item: Opened, bytes: ByteArray, family: Offline.Family? = null, via: String? = null): File {
    val entry = Offline.Entry(item.id, item.name, item.node.currentVersion!!.id, item.size, item.metadata.mime, "2026-12-01T00:00:00Z", item.node.workspaceId, via, family,
        if (family == null) 0 else item.node.changeSeq ?: 0)
    val file = File(KeptReadable.version(context, entry)!!, Offline.leaf(item.name))
    check(file.parentFile!!.isDirectory || file.parentFile!!.mkdirs())
    file.writeBytes(bytes)
    KeptLists.change(context) { list -> list.copy(entries = list.entries.filterNot(entry.key::names) + entry) }
    return file
}

/* Where an earlier version put `key`'s file of that version. */
internal fun Offline.versionFolder(context: Context, key: Offline.Key, versionId: String): File? =
    KeptReadable.version(context, Offline.Entry(key.id, "", versionId, null, null, "", key.workspaceId, family = key.groupId?.let { Offline.Family(it, null) }))
