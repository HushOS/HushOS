package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.vault.Opened
import java.io.File

/* A file kept as versions before the sealed store kept it: readable, in its version's folder, and on the list. */
fun keepReadable(context: Context, item: Opened, bytes: ByteArray, family: Offline.Family? = null, via: String? = null) {
    val key = Offline.Key(item.id, item.node.workspaceId, family?.groupId)
    val folder = Offline.versionFolder(context, key, item.node.currentVersion!!.id)!!
    check(folder.isDirectory || folder.mkdirs())
    File(folder, Offline.leaf(item.name)).writeBytes(bytes)
    Offline.remember(context, item, via, family)
}
