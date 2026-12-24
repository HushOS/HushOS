package com.hushos.app.data.drive

import java.util.concurrent.atomic.AtomicReferenceArray

/*
 * What many rows of a session say alike (their drive, their folder, who signed them, a type, a kind), held once: read from JSON
 * each row would have a copy of its own. A small table with one place for each hash, so it stays small whatever comes, and two
 * that want one place only cost a copy. Safe from any thread: a value is only ever put in place of an equal or another one.
 */
internal class Alike {
    private val held = AtomicReferenceArray<Any>(1 shl 12)
    @Volatile private var over = false

    @Suppress("UNCHECKED_CAST")
    fun <T : Any> of(value: T): T {
        val hash = value.hashCode()
        val at = (hash xor (hash ushr 12) xor (hash ushr 24)) and (held.length() - 1)
        val same = held.get(at)
        if (same == value) return same as T
        held.set(at, value)
        // The session ended before this was put here, or just then: a file's type stays no longer than its row.
        if (over) held.set(at, null)
        return value
    }

    /* The session ended: nothing of its rows stays, nor of one still being opened. */
    fun shut() {
        over = true
        for (at in 0 until held.length()) held.set(at, null)
    }
}

/* A row as it is held, with what it says as others do from the session's one copy. */
internal fun NodeView.light(alike: Alike): NodeView = light().let { it.sealedAs(it.sealed.of(alike.of(it.workspaceId))) }.let { row ->
    row.copy(
        workspaceId = alike.of(row.workspaceId), parentId = row.parentId?.let(alike::of), kind = alike.of(row.kind), metadataSigner = row.metadataSigner?.let(alike::of),
        currentVersion = row.currentVersion?.let { it.copy(status = alike.of(it.status), signer = it.signer?.let(alike::of), objectStatus = it.objectStatus?.let(alike::of)) },
    )
}
