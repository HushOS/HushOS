package com.hushos.app.data.drive

import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import java.util.concurrent.ConcurrentHashMap

/* A workspace id as everything here compares and keys by it: the server's ids are UUIDs, whatever letters it sends. */
private fun canonical(workspaceId: String) = workspaceId.lowercase()

/*
 * Node keys and opened rows, by workspace and node. A share or a link brings a key for an
 * id the server chose: kept under the id alone, a share naming one of this account's own
 * nodes would replace that node's key, and the next write under it would be sealed with a
 * key the server knows. Keyed by (workspace, node), another workspace's key never answers
 * for this account's own. A lookup by id alone (what the UI passes) takes this account's
 * own entry first, and another workspace's only when there is none.
 */
class NodeCache(private val ownWorkspace: () -> String?) {
    /*
     * The session ended (`shut`): nothing is held, and every question is refused, never answered with nothing, which would
     * say that a file is gone or a folder empty. What a call under way puts here after it goes at once.
     */
    @Volatile private var over = false
    private fun open() { if (over) throw SessionEnded() }
    private fun <T> kept(put: () -> T): T {
        open()
        return put().also { if (over) { clear(); throw SessionEnded() } }
    }
    private fun clear() { held.clear(); previous.clear(); gone.clear(); unread.clear() }
    fun shut() { over = true; clear() }

    /*
     * What is held of one node in one workspace, its key, its row or both, and of the same id in another (`more`), which is rare:
     * a drive has tens of thousands of nodes, and a map or two for each would cost more than the rows. Never changed, only replaced.
     * `ledger`: a family's area ledger opened it. A family folder's row and key are served only when they came this way: one a share
     * mount (or anything else) put here is never answered for a family's item. It is part of the entry, so none is ever read or
     * dropped with another's.
     */
    internal class Held(val workspaceId: String, val key: ByteArray?, val row: Opened?, val ledger: Boolean, val more: Held?) {
        fun with(key: ByteArray?, row: Opened?, ledger: Boolean) = Held(workspaceId, key, row, ledger, more)
        /* The same key and row from the same place, whatever else goes by the id. */
        fun isIt(other: Held?) = other != null && key === other.key && row === other.row && ledger == other.ledger
    }
    /* By node id: an id-only lookup stays one map read. */
    private val held = ConcurrentHashMap<String, Held>()

    private fun of(workspaceId: String, nodeId: String): Held? {
        val ws = canonical(workspaceId)
        var at = held[nodeId]
        while (at != null && at.workspaceId != ws) at = at.more
        return at
    }

    /* What is held of this node in this workspace, as it is now: its key, its row and where they came from belong together. */
    internal fun entry(workspaceId: String, nodeId: String): Held? { open(); return of(workspaceId, nodeId) }

    /* What is held of this node in this workspace as `now` makes it, in one step; nothing of it once it has neither key nor row. The row there was. */
    private fun change(workspaceId: String, nodeId: String, now: (mine: Held) -> Held): Opened? {
        val ws = canonical(workspaceId)
        var was: Opened? = null
        held.compute(nodeId) { _, first ->
            var mine: Held? = null
            var others: Held? = null
            var at = first
            while (at != null) {
                if (at.workspaceId == ws) mine = at else others = Held(at.workspaceId, at.key, at.row, at.ledger, others)
                at = at.more
            }
            was = mine?.row
            val next = now(mine ?: Held(ws, null, null, false, null))
            if (next.key == null && next.row == null) others else Held(ws, next.key, next.row, next.ledger, others)
        }
        return was
    }

    /*
     * The key a node had before the key change that reached it, with its epoch, while the server still serves it: what the
     * change hasn't reached below it opens under. Replaced or dropped each time the node (or its share) is opened again.
     */
    private val previous = ConcurrentHashMap<String, Pair<ULong, ByteArray>>()
    /*
     * Nodes the server said are gone (trashed from here, tombstoned in the feed, purged), by workspace and node as
     * rows are, until that workspace's row comes back: a share's node by the same id as one of this account's own
     * is another node. Not the rows dropped to be read again (`forget`, `forgetRows`): absence never means gone.
     */
    private val gone = ConcurrentHashMap<String, MutableSet<String>>()
    private fun at(workspaceId: String, nodeId: String) = canonical(workspaceId) + "|" + nodeId.lowercase()
    /*
     * Rows served that didn't open here and stand in for none this device held (damaged, sealed by a changed client, a later
     * format), by workspace and node, until they open or go. They hold no key and no name, so nothing is read or written
     * through them: a folder shows that they are there, and a kept copy of one stays.
     */
    private val unread = ConcurrentHashMap<String, NodeView>()
    /* Hears of each of this account's own rows that came or was dropped: what was there, what is, and whether the server says it is gone. */
    @Volatile internal var onOwnRow: ((id: String, was: Opened?, now: Opened?, gone: Boolean) -> Unit)? = null
    private fun tell(workspaceId: String, id: String, was: Opened?, now: Opened?, gone: Boolean = false) {
        val hear = onOwnRow ?: return
        if (ownWorkspace()?.let(::canonical) == canonical(workspaceId)) hear(id, was, now, gone)
    }

    fun unread(workspaceId: String, nodeId: String): NodeView? { open(); return unread[at(workspaceId, nodeId)] }

    fun putUnread(node: NodeView) = kept {
        unread[at(node.workspaceId, node.id)] = node.light()
        gone[node.id]?.remove(canonical(node.workspaceId))
        tell(node.workspaceId, node.id, null, null)
    }

    fun unreadIn(workspaceId: String): List<NodeView> = canonical(workspaceId).let { ws -> open(); unread.filterKeys { it.startsWith("$ws|") }.values.toList() }

    /* Every unread row of one workspace dropped, as it is read again whole. */
    fun forgetUnread(workspaceId: String) { canonical(workspaceId).let { ws -> unread.keys.removeIf { it.startsWith("$ws|") } } }

    /* Whether the row and key held for this entry came through a family's area ledger. */
    fun viaLedger(workspaceId: String, nodeId: String): Boolean { open(); return of(workspaceId, nodeId)?.ledger == true }

    fun key(workspaceId: String, nodeId: String): ByteArray? { open(); return of(workspaceId, nodeId)?.key }
    /* The node's key at `epoch`, when that is the one it had before the key change under way. */
    fun previousKey(workspaceId: String, nodeId: String, epoch: ULong): ByteArray? =
        previous(workspaceId, nodeId)?.takeIf { it.first == epoch }?.second

    /* The node's key from before the key change under way, and its epoch, whatever epoch is asked for (Vault.openAll). */
    fun previous(workspaceId: String, nodeId: String): Pair<ULong, ByteArray>? { open(); return previous[at(workspaceId, nodeId)] }

    /* As the server serves it now: null once the key change is over. */
    fun keepPrevious(workspaceId: String, nodeId: String, key: Pair<ULong, ByteArray>?) = kept {
        if (key == null) previous.remove(at(workspaceId, nodeId)) else previous[at(workspaceId, nodeId)] = key
    }

    fun key(item: Opened): ByteArray? = key(item.node.workspaceId, item.id)
    fun row(workspaceId: String, nodeId: String): Opened? { open(); return of(workspaceId, nodeId)?.row }

    /* The workspaces this device holds a row of `nodeId` in. */
    fun workspacesOf(nodeId: String): Set<String> { open(); return generateSequence(held[nodeId]) { it.more }.filter { it.row != null }.mapTo(HashSet()) { it.workspaceId } }

    /* By id alone: this account's own row, or another workspace's when this account has none by that id. */
    fun find(nodeId: String): Opened? {
        open()
        // Looked through as it was read: read a second time it may have lost this account's own meanwhile, and a share would answer for it.
        val rows = generateSequence(held[nodeId] ?: return null) { it.more }.filter { it.row != null }
        val own = ownWorkspace()?.let(::canonical)
        return (rows.firstOrNull { it.workspaceId == own } ?: rows.firstOrNull())?.row
    }

    /*
     * `find`, while the row is still somewhere a person can see it: not in the trash, and no folder above it
     * (as far as this device holds them, in the row's own workspace) in the trash either. Trashing a folder
     * marks only the folder, so a file inside stays an untrashed row the whole time it is gone. Nor is one whose
     * folder the server said is gone (`gone`): what was inside keeps its rows until its own tombstones. `seenIn`: where
     * a folder this device doesn't hold now (dropped to be read again) was last seen, so it is climbed past.
     */
    fun live(nodeId: String, workspaceId: String? = null, seenIn: (workspaceId: String, nodeId: String) -> String? = { _, _ -> null }): Opened? {
        // In a given workspace only, when the caller knows which node it means (Info, after it showed one).
        val row = (if (workspaceId != null) row(workspaceId, nodeId) else find(nodeId)) ?: return null
        var cursor: Opened? = row
        var steps = 0
        while (cursor != null && steps++ < 256) {
            if (cursor.node.trashedAt != null) return null
            var above = cursor.node.parentId
            cursor = null
            while (above != null && steps++ < 256) {
                cursor = row(row.node.workspaceId, above)
                if (cursor != null) break
                if (gone(row.node.workspaceId, above)) return null
                // One that doesn't open here still says whether it is in the trash, and where it is.
                val shut = unread(row.node.workspaceId, above)
                if (shut?.trashedAt != null) return null
                above = if (shut != null) shut.parentId else seenIn(row.node.workspaceId, above)
            }
        }
        return row
    }

    /* A key alone (a rotation's): never one the ledger opened, so the entry is no longer answered as the ledger's. */
    fun putKey(workspaceId: String, nodeId: String, key: ByteArray) = kept {
        change(workspaceId, nodeId) { it.with(key, it.row, ledger = false) }
    }

    /* Drops a key this device held for no row before (a rotation's batch that never reached the server). */
    fun dropKey(workspaceId: String, nodeId: String) {
        change(workspaceId, nodeId) { it.with(null, it.row, ledger = false) }
    }

    /*
     * A row and its key, under the workspace the row says it is in, in place of what is held of it and in one step: the screens read
     * without a lock, and find the row from before or this one, never none.
     */
    fun put(row: Opened, key: ByteArray, viaLedger: Boolean = false) = kept {
        val was = change(row.node.workspaceId, row.id) { it.with(key, row, viaLedger) }
        unread.remove(at(row.node.workspaceId, row.id))
        gone[row.id]?.remove(canonical(row.node.workspaceId))
        tell(row.node.workspaceId, row.id, was, row)
    }

    /* The same row held another way, its key and where it came from as they are; not once another took its place. */
    fun replace(was: Opened, now: Opened) { kept { change(was.node.workspaceId, was.id) { if (it.row === was) it.with(it.key, now, it.ledger) else it } } }

    /* Drops the row to be read again (its key stays, for children still wrapped under it). */
    fun forget(workspaceId: String, nodeId: String) {
        change(workspaceId, nodeId) { it.with(it.key, null, it.ledger) }?.let { tell(workspaceId, nodeId, it, null) }
    }

    /* Drops the row of `was`, which its newer copy didn't open in place of, and with `keyToo` its key; not once another entry took its place. */
    internal fun drop(nodeId: String, was: Held, keyToo: Boolean) {
        var dropped = false
        change(was.workspaceId, nodeId) { now ->
            dropped = was.isIt(now)
            if (!dropped) now else if (keyToo) now.with(null, null, ledger = false) else now.with(now.key, null, now.ledger)
        }
        if (dropped) was.row?.let { tell(was.workspaceId, nodeId, it, null) }
    }

    /* Drops the row because the server said it is gone: `gone` answers for it until it comes back. */
    fun remove(workspaceId: String, nodeId: String) {
        gone.getOrPut(nodeId) { ConcurrentHashMap.newKeySet() }.add(canonical(workspaceId))
        unread.remove(at(workspaceId, nodeId))
        tell(workspaceId, nodeId, change(workspaceId, nodeId) { it.with(it.key, null, it.ledger) }, null, gone = true)
    }

    /* The server has it again, or still: no row of it is held, and it isn't gone. */
    fun notGone(workspaceId: String, nodeId: String) { gone[nodeId]?.remove(canonical(workspaceId)) }

    fun gone(workspaceId: String, nodeId: String): Boolean { open(); return gone[nodeId]?.contains(canonical(workspaceId)) == true }

    fun forgetRows() { for ((id, first) in held) generateSequence(first) { it.more }.forEach { forget(it.workspaceId, id) } }

    /*
     * Keeps a received share's root under the share's workspace, and only when that is not `own` and the
     * root is the share's node in it; refused, nothing is kept and this account's own entry stays as it was. `before`: its
     * key from before a key change under way, if the share carried one that opened.
     */
    fun adoptShare(share: ShareView, own: String, row: Opened, key: ByteArray, before: Pair<ULong, ByteArray>? = null): Opened {
        checkShare(share, own)
        if (row.node.workspaceId != share.workspaceId || row.id != share.node.id) throw ShareRefused("This share does not match its folder.")
        put(row, key)
        keepPrevious(share.workspaceId, row.id, before)
        return row
    }

    fun rowsIn(workspaceId: String): List<Opened> = canonical(workspaceId).let { ws -> open(); held.keys.mapNotNull { of(ws, it)?.row } }

    /* Every key and row of one workspace dropped (a family folder its family no longer opens here); the node ids. */
    fun forgetWorkspace(workspaceId: String): Set<String> {
        val gone = HashSet<String>()
        val ws = canonical(workspaceId)
        for (id in held.keys) if (of(ws, id) != null) {
            change(ws, id) { it.with(null, null, ledger = false) }
            gone.add(id)
        }
        val prefix = "$ws|"
        previous.keys.removeIf { it.startsWith(prefix) }
        forgetUnread(ws)
        return gone
    }
}

/* A refusal written for people: shown as it is, never as "That didn’t work". */
open class Refused(val title: String, message: String) : Exception(message)

/* The version that was asked for isn't the file's any more: another try reads the one that took its place. */
class ReplacedSince : Refused("Couldn’t open", "It changed meanwhile. Try again.")

/* Rows and documents are sealed in envelope suite 1; any other is a later format this app can't read. */
const val ENVELOPE_SUITE = 1

/*
 * An item the server serves that doesn't open here: damaged, or sealed by a client this one can't read. Never taken for one
 * that is gone (NotFound), so nothing kept or owed for it is let go of.
 */
class ItemUnreadable : Refused("Couldn’t open", "This item can’t be read here.")

/* The folder an upload was to go into is gone, by the server's own word (Vault.intoFolder): its Retry saves it in Files. */
class FolderGone : Refused("Its folder is gone", com.hushos.app.data.TransferQueue.FOLDER_GONE)

class NewerFormat : Refused("Update HushOS", "Made by a newer HushOS. Update to open it.")

fun checkSuite(suite: Int) {
    if (suite != ENVELOPE_SUITE) throw NewerFormat()
}

class ShareRefused(message: String) : Refused("This share was refused", message)

/*
 * A received share is opened only into another workspace than this account's own, and only
 * for a node of the workspace it was sealed for: anything else would put a key the server
 * chose beside this account's own.
 */
fun checkShare(share: ShareView, ownWorkspace: String) {
    // In any letters: the cache keys by the lowercase id, and so must the check in front of it.
    if (canonical(share.workspaceId) == canonical(ownWorkspace)) throw ShareRefused("This share points into your own drive and was refused.")
    if (share.node.workspaceId != share.workspaceId) throw ShareRefused("This share does not match its folder.")
}

/* A node the server answered a write with must be the one written, in the workspace written to; otherwise nothing is kept. */
fun checkWritten(node: NodeView, workspaceId: String, nodeId: String) {
    if (node.workspaceId != workspaceId || node.id != nodeId) throw ApiError(502, "HushOS answered with a different item. Refresh to see what was saved.")
}
