package com.hushos.app.data.drive

import android.content.Context
import java.io.File

/* What a kept file says, sealed or readable; null where it isn't here or doesn't open. */
internal fun Offline.bytes(context: Context, entry: Offline.Entry): ByteArray? = kept(context, entry)?.bytes()

internal fun KeptFile.bytes(): ByteArray = when (this) {
    is KeptFile.Readable -> file.readBytes()
    is KeptFile.Sealed -> reader().use { it.readAt(0uL, it.size()) }
}

/* The folder a sealed entry's object and card are in. */
internal fun Offline.sealedFolder(context: Context, entry: Offline.Entry): File = KeptLists.sealed(context)!!.store.folder(KeptPlace.of(entry)!!)

/* What every kept file on the disk says, whatever the lists say of it; a sealed one that doesn't open, or isn't whole, by where it is, or as set aside by a removal. */
internal fun Offline.everything(context: Context): List<String> {
    val root = File(context.filesDir, KeptStore.DIR)
    val sealed = root.walkTopDown().filter { it.isFile && it.parentFile != root && it.name != KeptStore.CARD }.map { file ->
        val at = file.relativeTo(root).path.split('/')
        val ids = at.subList(at.size - 4, at.size - 1)
        val place = KeptPlace.of(ids[0], ids[1], ids[2], if (at[0] == "family") at[1] else null)
        val kept = if (file.name != KeptStore.OBJECT || place == null) null else KeptLists.sealed(context)?.let { (it.store.open(place, it.key) as? KeptPresence.There)?.value }
        kept?.reader()?.use { it.readAt(0uL, it.size()).decodeToString() } ?: file.relativeTo(root).path
    }.toList()
    return (root(context).walkTopDown().filter { it.isFile && it.extension != "json" && it.name != KeptStore.CARD }.map { if (it.name == KeptStore.OBJECT) "set aside" else it.readText() }.toList() + sealed).sorted()
}
