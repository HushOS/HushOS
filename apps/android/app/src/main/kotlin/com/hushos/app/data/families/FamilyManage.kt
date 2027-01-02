package com.hushos.app.data.families

import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.ADD_LINKS_KIND
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.trust.AccountChange
import com.hushos.app.data.trust.Added
import com.hushos.app.data.trust.GuardWords
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.trust.firstNameOf
import com.hushos.app.data.vault.familyPin
import com.hushos.app.data.vault.identityEnvelope
import com.hushos.app.data.vault.listedIdentity
import com.hushos.app.data.vault.ownIdentities
import com.hushos.core.AdmitInvitation
import com.hushos.core.ChainRoute
import com.hushos.core.CoreException
import com.hushos.core.GrantsCall
import com.hushos.core.GroupRole
import com.hushos.core.Handover
import com.hushos.core.InvitationSigned
import com.hushos.core.MembersRole
import com.hushos.core.OutboxCall
import com.hushos.core.OutboxHold
import com.hushos.core.OutboxStep
import com.hushos.core.OwedGrant
import com.hushos.core.RosterCall
import com.hushos.core.SignerHistory
import com.hushos.core.base64urlDecode
import com.hushos.core.outboxStep
import com.hushos.core.shownName
import org.json.JSONObject
import java.io.File

/*
 * A manager's calls on a phone (docs/groups-mobile-plan.md, Android 5a; the web's members.tsx, family-trust.ts and
 * lib/groups/outbox.ts): Invite someone, the invitations still open, who is waiting to join, Let them in and Not now.
 * Every roster call is the core's (`admit_body`): signed once over the family's committed chain, kept in the outbox
 * before the first send, and sent again byte for byte until the server gives a definite answer (`outbox_step`). After a
 * lock, a kill or a relaunch the kept entry is read back by the core (`outbox_open`), which answers whether it is sent
 * as it is, held, or already landed or overtaken; nothing is signed again for it.
 */

/*
 * The outbox (the web's `outbox` store): each roster call's sealed entry, kept before it is first sent and deleted on a
 * definite answer. In `noBackupFilesDir/groups/outbox/`, so every wipe of the account's family records takes it too
 * (FamilyRecords.deleteAll). One file per entry, written beside and moved over; under the records' lock and session.
 */
class FamilyOutbox(private val folder: File, private val open: () -> Boolean = { true }) {
    /* `operation`: what a role call does (RoleOperation's wire name), kept in the entry's own file; null for any other call or an earlier entry. */
    /* `confirmed`: the roles Let them in last showed for an admission's person (`confirm`); none when nobody confirmed again. */
    data class Kept(val outboxId: String, val entry: String, val operation: String? = null, val confirmed: Set<String>? = null)

    private fun file(userId: String, groupId: String, outboxId: String): File? {
        val ids = listOf(userId.lowercase(), groupId.lowercase(), outboxId.lowercase())
        if (ids.any { !FamilyRecords.valid(it) }) return null
        return File(folder, "${ids[0]}_${ids[1]}_${ids[2]}.call")
    }

    /*
     * One entry, as one file: the core's sealed entry, its recheck marker (none once settled) and its notes, written beside
     * and moved over in one rename, so no crash leaves a marker or notes describing another version of the call than the one
     * on disk. An entry from before (5a: the sealed entry alone) reads as that entry, settled, with no notes.
     */
    private data class Stored(val entry: String, val recheck: Recheck?, val cleared: List<Pair<String, String>>, val operation: String? = null, val confirmed: Set<String>? = null)

    private fun read(target: File): Stored? {
        if (!target.exists()) return null
        val text = try { target.readText() } catch (_: Exception) { throw OutboxUnreadable() }
        if (!text.startsWith("{")) return Stored(text, null, emptyList())
        return try {
            val json = JSONObject(text)
            val recheck = json.optJSONObject("recheck")?.let { r ->
                val areas = r.getJSONArray("areas").let { a -> (0 until a.length()).map { a.getString(it).lowercase() }.toSet() }
                val docs = r.getJSONArray("replaced").let { a -> (0 until a.length()).map { a.getJSONArray(it) } }
                Recheck(areas, docs.map { com.hushos.core.ReplacedDocument(it.getString(0), it.getString(1)) })
            }
            val cleared = json.optJSONArray("cleared")?.let { a -> (0 until a.length()).map { a.getJSONArray(it).let { row -> row.getString(0) to row.getString(1) } } }.orEmpty()
            val operation = if (json.isNull("operation")) null else json.optString("operation").takeIf { it.isNotEmpty() }
            Stored(json.getString("entry"), recheck, cleared, operation,
                json.optJSONArray("confirmed")?.let { roles -> (0 until roles.length()).map(roles::getString).toSet() })
        } catch (_: Exception) {
            throw OutboxUnreadable()
        }
    }

    private fun write(outboxId: String, target: File, stored: Stored) {
        try {
            folder.mkdirs()
            val json = JSONObject().put("entry", stored.entry)
                .put("cleared", org.json.JSONArray(stored.cleared.map { org.json.JSONArray(listOf(it.first, it.second)) }))
            stored.operation?.let { json.put("operation", it) }
            stored.confirmed?.let { json.put("confirmed", org.json.JSONArray(it.sorted())) }
            stored.recheck?.let { r ->
                json.put("recheck", JSONObject().put("areas", org.json.JSONArray(r.areas.map { it.lowercase() }.sorted()))
                    .put("replaced", org.json.JSONArray(r.replaced.map { org.json.JSONArray(listOf(it.workspaceId.lowercase(), it.kind)) })))
            }
            val next = File(target.path + ".next")
            next.writeText(json.toString())
            beforeWrite(outboxId, stored.entry)
            if (!next.renameTo(target)) throw java.io.IOException("not moved")
        } catch (_: Exception) {
            throw OutboxUnsaved()
        }
    }

    /*
     * Kept before the first send, with its recheck marker when it carries documents on empty (never sendable before the
     * read-again), its notes as they were, and what a role call does (`operation`, in the same write: never an entry
     * without it; a rebuild keeps the one it had): one write that may not be on disk throws, and nothing is sent.
     */
    fun put(userId: String, groupId: String, outboxId: String, entry: String, recheck: Recheck? = null, operation: String? = null) = synchronized(FamilyCopies.LOCK) {
        if (!open()) throw OutboxUnsaved()
        val target = file(userId, groupId, outboxId) ?: throw OutboxUnsaved()
        val before = try { read(target) } catch (_: OutboxUnreadable) { throw OutboxUnsaved() }
        write(outboxId, target, Stored(entry, recheck, before?.cleared.orEmpty(), operation ?: before?.operation, before?.confirmed))
    }

    /*
     * What was confirmed since for the person an admission lets in: from here on whoever finds the entry sends it only if its
     * body gives exactly these roles. On disk before anything is asked of the server, so no failure or stop after it leaves
     * the old bytes to a resume; one that can't be written throws.
     */
    fun confirm(userId: String, groupId: String, outboxId: String, roles: Set<String>) = synchronized(FamilyCopies.LOCK) {
        if (!open()) throw OutboxUnsaved()
        val target = file(userId, groupId, outboxId) ?: throw OutboxUnsaved()
        val stored = read(target) ?: return@synchronized
        if (stored.confirmed != roles) write(outboxId, target, stored.copy(confirmed = roles))
    }

    /*
     * Dropped after a definite answer. A file that stays throws: left, it would be read again at the next open (judged
     * by the core then, never signed again), but the answer that dropped it isn't to be taken as done. Its notes go with it.
     */
    fun delete(userId: String, groupId: String, outboxId: String) = synchronized(FamilyCopies.LOCK) {
        if (!open()) return@synchronized
        val target = file(userId, groupId, outboxId) ?: return@synchronized
        if (!target.delete() && target.exists()) throw OutboxUnsaved()
    }

    /*
     * A kept entry whose notes aren't settled yet: the folders a staging or rebuild made rotations for (`areas`) and the
     * documents the core carried on empty in them (`replaced`). Kept in the entry's own file, with the call it describes;
     * removed only by `settle`, in the same write as the notes it rewrites. While it stands the entry is never sent (sendKept
     * finishes it first), whatever process or open finds it.
     */
    data class Recheck(val areas: Set<String>, val replaced: List<com.hushos.core.ReplacedDocument>)

    /* The entry's unsettled recheck, or none. One that can't be read throws, never reads as none. */
    fun recheck(userId: String, groupId: String, outboxId: String): Recheck? {
        val target = file(userId, groupId, outboxId) ?: return null
        return read(target)?.recheck
    }

    /*
     * The recheck settled, in one write: the entry as read again (`entry`), the notes of every folder it rebuilt (`areas`)
     * replaced by what it now carries on empty (`replaced`: a document read fine in a later rebuild is never announced as
     * emptied; other folders' notes stay), and no marker. Notes are the web's entry notices, said once the call lands.
     */
    fun settle(userId: String, groupId: String, outboxId: String, entry: String, areas: Collection<String>,
        replaced: Collection<com.hushos.core.ReplacedDocument>) = synchronized(FamilyCopies.LOCK) {
        if (!open()) throw OutboxUnsaved()
        val target = file(userId, groupId, outboxId) ?: throw OutboxUnsaved()
        val before = try { read(target) } catch (_: OutboxUnreadable) { throw OutboxUnsaved() }
        val rebuilt = (areas + replaced.map { it.workspaceId }).map { it.lowercase() }.toSet()
        val kept = before?.cleared.orEmpty().filter { (ws, _) -> ws !in rebuilt }
        val all = (kept + replaced.map { it.workspaceId.lowercase() to it.kind }).distinct().sortedBy { it.first + " " + it.second }
        write(outboxId, target, Stored(entry, null, all, before?.operation, before?.confirmed))
    }

    /*
     * A removal the person confirmed and that hasn't ended: whom, the lapsed plans they confirmed end (ids), whether they asked
     * to stop them managing first, and their first name. Kept before anything of it changes, and dropped only at a definite
     * end, so a removal stopped part way (a departure to mark left first, a demotion with no answer, a process killed) goes
     * on at the next open (resumeOutbox).
     *
     * Bound to the membership confirmed, by content and version: `confirmed` is their entry on the row the person pressed
     * (its version, roles and keys), and `demoted` the entry this removal's own demotion leaves when it lands (the same keys,
     * the roles without managing, at the member list's next version; written before it is staged). An entry matching
     * neither exactly is a state nobody confirmed (a role or key change, being let in again, another manager's change at
     * the version the demotion would have taken): the intent ends without acting on it (bound). An intent kept before the
     * binding has neither: never acted on.
     */
    data class Removal(val userId: String, val first: String, val endsLapsed: List<String>, val demote: Boolean, val confirmed: Membership?,
        val demoted: Membership? = null,
        /* The outbox entry this removal staged last (its demotion, a mark-left or the removal), linked before it is written. */
        val outboxId: String? = null,
        /* When the manager confirmed it (ms), or when one kept without a time was first seen. */
        val at: Long? = null,
        /*
         * A kept call of it landed with nobody waiting on it, said once the family was read: true for one that took them out,
         * false for a step before that.
         */
        val landed: Boolean? = null) {
        /* Whether `member` (their active entry now) is exactly the membership this removal was confirmed against, or the one its own demotion leaves. */
        fun bound(member: FamilyMember): Boolean {
            val now = Membership.of(member)
            return confirmed != null && (now == confirmed || (demote && demoted != null && now == demoted))
        }
    }

    /* A member's entry as a removal is bound to it: the member list version it last changed at, its roles, its keys' commitment. */
    data class Membership(val since: Long, val roles: List<String>, val commitment: String?) {
        /* The entry taking managing away leaves: the same keys, the roles without it, at `version`. */
        fun demotedAt(version: Long) = Membership(version, roles - "members", commitment)

        fun json(): JSONObject = JSONObject().put("since", since).put("roles", org.json.JSONArray(roles)).put("commitment", commitment ?: JSONObject.NULL)

        companion object {
            fun of(member: FamilyMember) = Membership(member.since.toLong(), member.roles.sorted(), member.commitment)

            fun from(json: JSONObject?): Membership? = json?.let { m ->
                val roles = m.getJSONArray("roles")
                Membership(m.getLong("since"), (0 until roles.length()).map(roles::getString).sorted(), if (m.isNull("commitment")) null else m.getString("commitment"))
            }
        }
    }

    private fun removalsFile(userId: String, groupId: String): File? {
        val ids = listOf(userId.lowercase(), groupId.lowercase())
        if (ids.any { !FamilyRecords.valid(it) }) return null
        return File(folder, "${ids[0]}_${ids[1]}.removals")
    }

    /* The removals under way, oldest first; a file that can't be read throws (never read as none: a promise would be lost). */
    fun removals(userId: String, groupId: String): List<Removal> {
        val file = removalsFile(userId, groupId) ?: return emptyList()
        if (!file.exists()) return emptyList()
        return try {
            val list = org.json.JSONArray(file.readText())
            (0 until list.length()).map { i ->
                val row = list.getJSONObject(i)
                val plans = row.getJSONArray("endsLapsed")
                Removal(row.getString("userId").takeIf(FamilyRecords::valid) ?: throw OutboxUnreadable(), row.getString("first"),
                    (0 until plans.length()).map(plans::getString), row.getBoolean("demote"), Membership.from(row.optJSONObject("confirmed")),
                    Membership.from(row.optJSONObject("demoted")), row.optString("outboxId").takeIf(FamilyRecords::valid), row.optLong("at").takeIf { it > 0 },
                    if (row.has("landed")) row.getBoolean("landed") else null)
            }
        } catch (unreadable: OutboxUnreadable) {
            throw unreadable
        } catch (_: Exception) {
            throw OutboxUnreadable()
        }
    }

    private fun writeRemovals(userId: String, groupId: String, list: List<Removal>) {
        if (!open()) throw OutboxUnsaved()
        val file = removalsFile(userId, groupId) ?: throw OutboxUnsaved()
        try {
            if (list.isEmpty()) {
                if (!file.delete() && file.exists()) throw java.io.IOException("not deleted")
                return
            }
            folder.mkdirs()
            val json = org.json.JSONArray(list.map {
                JSONObject().put("userId", it.userId.lowercase()).put("first", it.first).put("endsLapsed", org.json.JSONArray(it.endsLapsed)).put("demote", it.demote)
                    .apply { it.confirmed?.let { m -> put("confirmed", m.json()) }; it.demoted?.let { m -> put("demoted", m.json()) }; it.outboxId?.let { id -> put("outboxId", id) }; it.at?.let { at -> put("at", at) }; it.landed?.let { on -> put("landed", on) } }
            })
            val next = File(file.path + ".next")
            next.writeText(json.toString())
            if (!next.renameTo(file)) throw java.io.IOException("not moved")
        } catch (_: Exception) {
            throw OutboxUnsaved()
        }
    }

    fun keepRemoval(userId: String, groupId: String, removal: Removal) = synchronized(FamilyCopies.LOCK) {
        writeRemovals(userId, groupId, removals(userId, groupId).filter { !it.userId.equals(removal.userId, ignoreCase = true) } + removal)
    }

    fun dropRemoval(userId: String, groupId: String, target: String) = synchronized(FamilyCopies.LOCK) {
        val now = removals(userId, groupId)
        if (now.none { it.userId.equals(target, ignoreCase = true) }) return@synchronized
        writeRemovals(userId, groupId, now.filter { !it.userId.equals(target, ignoreCase = true) })
    }

    /*
     * Words still to be said to the person about this family (a landed rotation's documents carried on empty), kept from the
     * moment the call landed until the screens take them (`takeUnsaid`): a process that dies in between loses none.
     */
    private fun unsaidFile(userId: String, groupId: String): File? {
        val ids = listOf(userId.lowercase(), groupId.lowercase())
        if (ids.any { !FamilyRecords.valid(it) }) return null
        return File(folder, "${ids[0]}_${ids[1]}.unsaid")
    }

    fun keepUnsaid(userId: String, groupId: String, words: Collection<String>) = synchronized(FamilyCopies.LOCK) {
        if (words.isEmpty()) return@synchronized
        if (!open()) throw OutboxUnsaved()
        val file = unsaidFile(userId, groupId) ?: throw OutboxUnsaved()
        try {
            folder.mkdirs()
            val all = unsaid(file) + words
            val next = File(file.path + ".next")
            next.writeText(org.json.JSONArray(all).toString())
            if (!next.renameTo(file)) throw java.io.IOException("not moved")
        } catch (_: Exception) {
            throw OutboxUnsaved()
        }
    }

    /* The words kept to say, handed over and deleted together; none when there are none. */
    fun takeUnsaid(userId: String, groupId: String): List<String> = synchronized(FamilyCopies.LOCK) {
        if (!open()) return@synchronized emptyList()
        val file = unsaidFile(userId, groupId) ?: return@synchronized emptyList()
        val words = unsaid(file)
        if (words.isNotEmpty() && !file.delete() && file.exists()) return@synchronized emptyList()
        words.distinct()
    }

    private fun unsaid(file: File): List<String> {
        if (!file.exists()) return emptyList()
        return try {
            val list = org.json.JSONArray(file.readText())
            (0 until list.length()).map(list::getString)
        } catch (_: Exception) {
            emptyList()
        }
    }

    /*
     * What kept calls the staging gate sent first came to, while still to be said (`KeptEnd`): written before the entry is
     * deleted and kept until the screens take them (`takeEnds`), so a process killed in between loses none. One per outbox
     * id, so an entry that comes back after a crash is said once. iOS's FamilyRecords.UnsaidEnd.
     */
    private fun endsFile(userId: String, groupId: String): File? {
        val ids = listOf(userId.lowercase(), groupId.lowercase())
        if (ids.any { !FamilyRecords.valid(it) }) return null
        return File(folder, "${ids[0]}_${ids[1]}.ends")
    }

    fun keepEnd(userId: String, groupId: String, end: KeptEnd) = synchronized(FamilyCopies.LOCK) {
        if (!open()) throw OutboxUnsaved()
        val file = endsFile(userId, groupId) ?: throw OutboxUnsaved()
        // One that can't be read is never replaced (its ends would go with it): the write fails instead.
        val now = readEnds(file) ?: throw OutboxUnsaved()
        if (now.any { it.outboxId == end.outboxId }) return@synchronized
        writeEnds(file, now + end)
    }

    /* The ends kept to say for the family, oldest first, left on disk until each is read (`dropEnd`); none while unreadable. */
    fun ends(userId: String, groupId: String): List<KeptEnd> = synchronized(FamilyCopies.LOCK) {
        if (!open()) return@synchronized emptyList()
        val file = endsFile(userId, groupId) ?: return@synchronized emptyList()
        readEnds(file).orEmpty()
    }

    /* The end kept for this entry, if any (said from there: a resume after a crash never sends it again, nor says it twice). */
    fun endOf(userId: String, groupId: String, outboxId: String): KeptEnd? = ends(userId, groupId).firstOrNull { it.outboxId == outboxId.lowercase() }

    fun hasEnd(userId: String, groupId: String, outboxId: String): Boolean = endOf(userId, groupId, outboxId) != null

    fun dropEnd(userId: String, groupId: String, outboxId: String) = synchronized(FamilyCopies.LOCK) {
        if (!open()) return@synchronized
        val file = endsFile(userId, groupId) ?: return@synchronized
        val now = readEnds(file) ?: return@synchronized
        if (now.none { it.outboxId == outboxId.lowercase() }) return@synchronized
        writeEnds(file, now.filter { it.outboxId != outboxId.lowercase() })
    }

    /* None for a file that can't be read (never taken as empty); empty when there is none. */
    private fun readEnds(file: File): List<KeptEnd>? {
        if (!file.exists()) return emptyList()
        return try {
            val list = org.json.JSONArray(file.readText())
            (0 until list.length()).map { KeptEnd.from(list.getJSONObject(it)) ?: return null }
        } catch (_: Exception) {
            null
        }
    }

    private fun writeEnds(file: File, ends: List<KeptEnd>) {
        try {
            if (ends.isEmpty()) {
                if (!file.delete() && file.exists()) throw java.io.IOException("not deleted")
                return
            }
            folder.mkdirs()
            val next = File(file.path + ".next")
            next.writeText(org.json.JSONArray(ends.map(KeptEnd::json)).toString())
            if (!next.renameTo(file)) throw java.io.IOException("not moved")
        } catch (_: Exception) {
            throw OutboxUnsaved()
        }
    }

    /* The kinds `settle` left noted for an entry (words only: one that can't be read is none); none when nothing was. */
    fun cleared(userId: String, groupId: String, outboxId: String): List<String> {
        val target = file(userId, groupId, outboxId) ?: return emptyList()
        return try { read(target)?.cleared.orEmpty().map { it.second }.distinct() } catch (_: Exception) { emptyList() }
    }

    /* Every entry of this account's for the family, and its handover: a not-member wipe takes them with the family (the web's forgetGroup). */
    fun deleteGroup(userId: String, groupId: String) = synchronized(FamilyCopies.LOCK) {
        if (!open()) return@synchronized
        for (file in entries(userId, groupId)) {
            if (!file.delete() && file.exists()) throw OutboxUnsaved()
        }
        clearHandover(userId, groupId)
        removalsFile(userId, groupId)?.let { if (!it.delete() && it.exists()) throw OutboxUnsaved() }
        unsaidFile(userId, groupId)?.delete()
        // What was still to say about its calls goes with the family, its half-written copy too.
        endsFile(userId, groupId)?.let { file ->
            for (it in listOf(file, File(file.path + ".next"))) if (!it.delete() && it.exists()) throw OutboxUnsaved()
        }
    }

    /*
     * The organizer handover under way, by whom it goes to: kept before its first call is signed, so a handover the app
     * was killed in the middle of (billing given, not yet let go of) is finished at the next open. Deleted once it ends.
     */
    private fun handoverFile(userId: String, groupId: String): File? {
        val ids = listOf(userId.lowercase(), groupId.lowercase())
        if (ids.any { !FamilyRecords.valid(it) }) return null
        return File(folder, "${ids[0]}_${ids[1]}.handover")
    }

    /* The handover's record: whom it goes to, and whether its first call (billing to them) was staged yet. */
    data class KeptHandover(val to: String, val staged: Boolean)

    fun markHandover(userId: String, groupId: String, to: String, staged: Boolean = false) = synchronized(FamilyCopies.LOCK) {
        if (!open() || !FamilyRecords.valid(to.lowercase())) throw OutboxUnsaved()
        val target = handoverFile(userId, groupId) ?: throw OutboxUnsaved()
        try {
            beforeMark(staged)
            folder.mkdirs()
            val next = File(target.path + ".next")
            next.writeText(to.lowercase() + if (staged) "\nstaged" else "")
            if (!next.renameTo(target)) throw java.io.IOException("not moved")
        } catch (_: Exception) {
            throw OutboxUnsaved()
        }
    }

    /* A handover under way; none when none is. One that can't be read throws, never reads as none. */
    fun handover(userId: String, groupId: String): KeptHandover? {
        val file = handoverFile(userId, groupId) ?: return null
        if (!file.exists()) return null
        val lines = try { file.readText().trim().lines() } catch (_: Exception) { throw OutboxUnreadable() }
        val to = lines.firstOrNull()?.takeIf(FamilyRecords::valid) ?: throw OutboxUnreadable()
        return KeptHandover(to, lines.getOrNull(1) == "staged")
    }

    fun clearHandover(userId: String, groupId: String) = synchronized(FamilyCopies.LOCK) {
        if (!open()) return@synchronized
        val file = handoverFile(userId, groupId) ?: return@synchronized
        if (!file.delete() && file.exists()) throw OutboxUnsaved()
    }

    /*
     * This account's entries for the family, oldest first. A folder or an entry that can't be read throws (never an
     * empty or a partial list: a kept call missed here would be signed again, or skipped): only one read whole and then
     * refused by the core (`outbox_open`'s Sealed) is lost.
     */
    fun list(userId: String, groupId: String): List<Kept> {
        val prefix = "${userId.lowercase()}_${groupId.lowercase()}_"
        return entries(userId, groupId).sortedBy { it.lastModified() }.map { file ->
            val id = file.name.removePrefix(prefix).removeSuffix(".call")
            val stored = read(file) ?: throw OutboxUnreadable()
            Kept(id, stored.entry, stored.operation, stored.confirmed)
        }
    }

    /* The entry files named for this account and family; a folder that exists but can't be listed throws. */
    private fun entries(userId: String, groupId: String): List<File> {
        val prefix = "${userId.lowercase()}_${groupId.lowercase()}_"
        if (!folder.exists()) return emptyList()
        val files = folder.listFiles() ?: throw OutboxUnreadable()
        return files.filter { it.name.startsWith(prefix) && it.name.endsWith(".call") && FamilyRecords.valid(it.name.removePrefix(prefix).removeSuffix(".call")) }
    }

    companion object {
        /* Called before each entry file is moved into place (a test's crash between writes); the default does nothing. */
        @Volatile internal var beforeWrite: (outboxId: String, entry: String) -> Unit = { _, _ -> }

        /* Called before a handover record is written (a test's full disk); the default does nothing. */
        @Volatile internal var beforeMark: (staged: Boolean) -> Unit = {}

        fun of(context: android.content.Context, open: () -> Boolean = { true }) =
            FamilyOutbox(File(File(context.noBackupFilesDir, FamilyRecords.FOLDER), "outbox"), open)
    }
}

/* The outbox couldn't be read, or written, on this device: nothing is signed or sent, and the screens say so. */
class OutboxUnreadable : Refused("Nothing was changed", GuardWords.UNREADABLE)
class OutboxUnsaved : Refused("Nothing was changed", GuardWords.UNSAVED)

/* How a roster call ended, as the screens say it. */
sealed interface CallEnd {
    /* The server took it, and the family was synced. */
    data object Landed : CallEnd
    /* No definite answer yet: kept on this phone, sent again at the next open. */
    data class Pending(val reason: String) : CallEnd
    /*
     * Refused, in the families' words; the entry is gone. `code` and `data` are the server's, for a caller that acts on one
     * (a removal meeting `left-due`, `members-changed` or `ends-lapsed`); none for a refusal made here.
     */
    /* `said`: the server's own sentence. */
    data class Refused(val words: String, val code: String? = null, val data: JSONObject? = null, val said: String? = null) : CallEnd
    /* Another roster won at that version: dropped; build it again over the winner. */
    data object Stale : CallEnd
    /* Kept, never sent: an admission sealed to other keys than this account's pin of the person holds now. */
    data object OtherKeys : CallEnd
    /* The server said this account is not in the family: let go of (FamilySync.removedNow, published to the screens). */
    data object Wiped : CallEnd
    /* Kept for someone other than the person asked about: left as it is, nothing sent. */
    data object Other : CallEnd
    /* An admission with other roles than confirmed since (FamilyOutbox.confirm), and the server hasn't said whether it landed before: never sent, asked about again. */
    data object Withheld : CallEnd
}

/* What Let them in came to. */
sealed interface LetIn {
    data object Landed : LetIn
    data class Pending(val reason: String) : LetIn
    data class Refused(val words: String) : LetIn
    /* Their account changed since this phone pinned them: the changed-account notice, then let them in. */
    data class Changed(val change: AccountChange) : LetIn
    /* An earlier Let them in for them is kept for their keys before a change: dropped only on the person's say. */
    data object KeptOther : LetIn
    data object Wiped : LetIn
}

internal val FamilySync.outbox: FamilyOutbox get() = FamilyOutbox.of(vault.context) { !vault.closed }

/*
 * The words a refusal of a roster call says: the web's refusalCopy for every code route 17 answers (its chainAnswer, the
 * checks before it, the route's 426, 429 and 413), so none falls through to a retry that can't help. Where the web says
 * "Reload and try again", a phone says "Try again" (it has no page to reload), as it does for `unsupported`.
 */
internal fun callWords(answer: CallAnswer, first: String?, family: String = "this family"): String = when (answer.code) {
    "invalid" -> when (answer.data?.optString("reason")) {
        "stand-in" -> StandInWords.NOT_OFFERED
        "stand-in-managers" -> StandInWords.TOO_MANY
        else -> "Couldn’t save that change. Try again."
    }
    "succession-due" -> "A manager needs to finish an earlier change first. Try again later."
    "left-due" -> "Someone left the family. A manager must finish that before anyone joins or roles change."
    "members-changed", "stale" -> "$family changed while you were working on it. Try again."
    "busy" -> "This plan is already changing. Try again in a moment."
    // The web's seats words. A phone never buys a place (billing is read only there): the server
    // refuses one that would need a purchase as `full`, said as the web's plain "no free places".
    "seats" -> when (answer.data?.optString("reason")) {
        "no-plan" -> "Choose a plan for $family before letting anyone in."
        "payer" -> "Every place in $family is taken. Ask the person who pays to add one."
        "cap" -> "The plan for $family allows no more members."
        else -> "Every place in $family is taken."
    }
    "no-plan" -> "Choose a plan for $family first, to invite people and make family folders."
    // Let them in: the newcomer's other family is never named to this one.
    "in-family" -> if (answer.data?.optString("reason") == "newcomer") "They’ve joined another family since they accepted. They can join yours once they leave it."
        else "You’re in a family already. Leave it before you create another."
    // No figure: managers learn only that the newcomer's files are more than what's free. Without the web's
    // "or move to a bigger plan": a phone's billing is read only (owner, 2026-11-03).
    "pool-full" -> "Their files don’t fit in the family’s space. Make room, then let them in."
    "unsupported" -> "Update HushOS to do this."
    "forbidden" -> "Only someone who manages the family can do that."
    "not-member" -> FamilyWords.NOT_IN_FAMILY
    "not-pending" -> first?.let { "$it isn’t waiting to join any more." } ?: "They aren’t waiting to join any more."
    "held" -> "Another manager paused your changes for now."
    "rotating", "epoch-stale", "root-moved", "document-stale" -> "A family folder is being updated. Try again in a moment."
    "root-mid-rotation" -> "A family folder is stuck in a key change. Contact the server’s operator."
    "not-rotating", "area-moved" -> "A family folder changed meanwhile. Try again."
    "no-seal" -> "Another manager needs to open the family first. Try again later."
    "area-limit" -> answer.data?.takeIf { it.has("limit") }?.optInt("limit")?.let { "A family can have at most $it folders here." }
        ?: "This family can’t have more folders here."
    "grants-due" -> GRANTS_DUE
    "already-member" -> "That person is already in the family."
    // Only a folder's deletion is refused with this, and only one sent again later says it: the question comes up again otherwise.
    FilesWaiting.CODE -> "A family folder wasn’t deleted: more files came in."
    "too-large" -> "That change is too large for this server."
    "rate-limited" -> "Too many tries. Try again later."
    "unavailable" -> "Something went wrong. Try again in a moment."
    // A code this app doesn't know (a newer server): the web's own fallback.
    null -> if (answer.status == 0) GroupsApiError.NO_ANSWER else "Something went wrong. Try again in a moment."
    else -> "Couldn’t save that change. Try again."
}

/*
 * One kept entry sent until a definite answer (the web's sendLocked), inside the family's turn: read back by the core
 * before every attempt (held while this account's pin of an admission's person no longer holds the keys it was staged
 * over; dropped when the committed chain already holds it or moved past it), then its very bytes sent. Unknown answers
 * are sent again a few times, then kept for the next open; grants a call is owed are posted first and the same bytes
 * sent again; `stale`, membership moves and refusals drop it; not-member lets go of the family as every removal does.
 * `only`: a call on that route (an admission of that person, a change of their roles), else `Other` and nothing is
 * touched. `names` gives a person's first name. `told`, for a call from earlier, is handed every outcome that drops the entry, with the call's
 * route (none for one that couldn't be read), before the entry is deleted: what a call came to is never lost with its
 * entry (a page left meanwhile, a later entry that throws). An admission whose very body gives other roles than were
 * confirmed since (`Kept.confirmed`) is never sent, by anyone: it ends as landed or overtaken when that is what it came to,
 * and is dropped otherwise (`settleWithheld`). `goesOn`: sent in the turn of the removal it belongs to, which goes on after
 * another manager's change landed first.
 */
internal fun FamilySync.sendKept(summary: GroupSummary, kept: FamilyOutbox.Kept, only: ChainRoute? = null, names: (String) -> String? = { null },
    told: ((ChainRoute?, CallEnd) -> Unit)? = null, saysLater: Boolean = false, goesOn: Boolean = false): CallEnd {
    val groupId = summary.id
    var resends = 0
    var fixes = 0
    var on: ChainRoute? = null
    // A rotating call rebuilt (its folders gathered again) is kept over the old entry, under the same outbox id.
    var current = kept
    fun words(answer: CallAnswer, first: String?) =
        (if (on is ChainRoute.Takeover) TakeoverWords.of(answer.code, answer.data) else null) ?: callWords(answer, first, summary.name)
    fun finish(end: CallEnd): CallEnd {
        // A call that landed changed the family: a pass's folder listing from before it is asked for again.
        if (end == CallEnd.Landed) chainLanded()
        // A landed rotation's lists of shares are this device's to judge by from now on; any other end drops their marks.
        carriesEnded(current.outboxId, end == CallEnd.Landed)
        val route = on
        val removal = outbox.removals(userId, groupId).firstOrNull {
            it.outboxId.equals(current.outboxId, ignoreCase = true) || route is ChainRoute.Remove && it.userId.equals(route.userId, ignoreCase = true)
        }
        // A refusal that only means "not yet" (removalWaits), or another change that landed first, ends the call, never the
        // removal: its intent stays, and goes on held to the membership confirmed.
        val keeps = end == CallEnd.Stale || end is CallEnd.Refused && removalWaits(end.code)
        val over = removal != null && (route == null || !keeps && (route is ChainRoute.Remove || end is CallEnd.Refused))
        // What is said of it: nothing of a removal that goes on, and of one that ended that they weren't removed.
        val said = when {
            // A take-over from earlier may have landed long ago: no word of who manages the family now.
            route is ChainRoute.Takeover && end == CallEnd.Landed && (told != null || saysLater) && !managesNow(groupId) -> null
            removal == null || route == null || end == CallEnd.Landed -> end
            !over -> null
            end is CallEnd.Refused -> end.copy(words = stoppedWords(removal.first, summary.name, end.code, end.said))
            else -> end
        }
        // One whose end is kept already (a crash after it was written, before the entry was deleted) is said from there.
        if (said != null && !outbox.hasEnd(userId, groupId, current.outboxId)) told?.invoke(route, said)
        // A call nobody waits on for its own answer (the staging gate's) keeps what it came to, to be said (takeKeptEnds),
        // before its entry goes: a process killed in between loses nothing, and a crash before the delete says it once.
        if (saysLater && said != null) KeptEnd.of(current.outboxId, route, said)?.let { outbox.keepEnd(userId, groupId, it) }
        // Documents a landed rotation carried on empty: kept to be said (FamilySync.takeCleared) before its notes go with the entry.
        if (end == CallEnd.Landed) outbox.keepUnsaid(userId, groupId, outbox.cleared(userId, groupId, current.outboxId).filter { it != ADD_LINKS_KIND }.map(::clearedWords))
        // Every finish is the entry's end for good. The removal it belongs to (by the link written before the entry was) goes
        // first, durably, when that end is the removal's own: its removal call landed or refused, or any entry of it lost
        // unopened or refused. Nothing then continues it over what the person was told. A step that landed (its demotion, a
        // departure marked left) keeps it: the removal goes on, bound to the membership confirmed.
        // One that landed with nobody waiting is let go of once the family was read (`landed`, or the next open).
        if (end == CallEnd.Landed && !goesOn && removal != null) outbox.keepRemoval(userId, groupId, removal.copy(landed = over))
        else if (over) outbox.dropRemoval(userId, groupId, removal!!.userId)
        // Billing's call of the handover kept here ends: the handover is staged from now on, whatever its marker said (one that
        // couldn't be written after the entry was kept), before the entry goes, so finishHandover never signs billing again.
        val handover = outbox.handover(userId, groupId)
        val about = (on as? ChainRoute.Member)?.userId
        if (handover != null && !handover.staged && kept.operation == RoleOperation.BILLING_TO.wire && about != null &&
            handover.to.equals(about, ignoreCase = true)) outbox.markHandover(userId, groupId, handover.to, staged = true)
        // Its step down refused for good: the handover ends here, both still organizers; Finish handing over to {first} is the
        // person's to press (never signed again by the next look at the record).
        if (handover != null && end is CallEnd.Refused && kept.operation == RoleOperation.STEP_DOWN.wire) outbox.clearHandover(userId, groupId)
        outbox.delete(userId, groupId, current.outboxId)
        return end
    }
    /*
     * A kept removal that went through with nobody waiting on it (its own turn, `goesOn`, says it itself): kept to be said,
     * once, if the member list read since no longer has them. Its call may have landed long ago, and they were let in again.
     * Not only its own call ends it: a list marking them left does, where they left by themselves.
     */
    fun landed(): CallEnd {
        val about = (on as? ChainRoute.Remove)?.userId
        val removal = if (goesOn) null else outbox.removals(userId, groupId).firstOrNull {
            it.userId.equals(about, ignoreCase = true) || it.outboxId.equals(current.outboxId, ignoreCase = true)
        }
        finish(CallEnd.Landed)
        val now = syncRevised(summary).state
        if (removal != null && now is FamilyState.Accepted) {
            val out = !inFamily(now.view, removal.userId)
            try {
                if (out) outbox.keepEnd(userId, groupId, KeptEnd(current.outboxId.lowercase(), KeptEnd.SAID, removedWords(removal.first, summary.name)))
                if (out || about != null) outbox.dropRemoval(userId, groupId, removal.userId)
            } catch (_: OutboxUnsaved) {}
        }
        return CallEnd.Landed
    }
    while (true) {
        // The settings read afresh first: the core judges an admission against this account's pin of them now. A read
        // that fails sends nothing (the ledger still holds the last settings, whose pin another device may have
        // replaced): no answer keeps the entry for the next try, anything else is passed on, the entry kept.
        try {
            vault.familyPin(groupId)
        } catch (failed: Exception) {
            if (failed is NotAuthenticated || !settingsUnavailable(failed)) throw failed
            // Pending only for the caller's own call: whose it is read from the entry (the settings as last read), and one
            // of anyone else, or that doesn't open, is left alone, never said as kept for them.
            if (only != null) {
                val last = try { ledger.outboxOpen(groupId, current.outboxId, userId, current.entry) } catch (_: CoreException) { null }
                if (last == null || !sameRoute(last.route(), only)) return CallEnd.Other
                if (withheld(last, kept.confirmed)) return CallEnd.Withheld
            }
            return CallEnd.Pending(GroupsApiError.NO_ANSWER)
        }
        val read = try {
            ledger.outboxOpen(groupId, current.outboxId, userId, current.entry)
        } catch (sealed: CoreException.Sealed) {
            // Not an entry of this account's any more (sealed before a master-key change): never sent, deleted, said lost.
            return finish(CallEnd.Refused("A change to ${summary.name} was lost before it was sent. Make it again."))
        }
        on = read.route()
        if (only != null && !sameRoute(read.route(), only)) return CallEnd.Other
        // Its end was recorded already (the process died before the entry was deleted): that end is final, never sent
        // again (a refusal resent could land, and the person would be told it was refused).
        outbox.endOf(userId, groupId, current.outboxId)?.let { return finish(it.end()) }
        val first = personOf(read.route())?.let(names)
        if (withheld(read, kept.confirmed)) return settleWithheld(summary, read.route())?.let { finish(it) } ?: CallEnd.Withheld
        // Documents still to be read again: done first (read, rebuilt, noted), and the entry read again before anything is sent.
        if (read is OutboxCall.Send) {
            val recheck = outbox.recheck(userId, groupId, current.outboxId)
            if (recheck != null) {
                current = finishRecheck(groupId, current, read.body, recheck)
                continue
            }
        }
        val (route, body) = when (read) {
            is OutboxCall.Send -> read.route to read.body
            // AwaitingCheck and Committed are the web's own entries (an earlier web version's held-back admission, a
            // creation); a phone's outbox holds only what it staged, so only OtherKeys is met here.
            is OutboxCall.Hold -> {
                if (read.reason != OutboxHold.OTHER_KEYS) return CallEnd.Pending("Kept on this device.")
                return when (val retired = retireOrphan(summary, read.route)) {
                    null -> CallEnd.OtherKeys
                    // The sync let go of the family (not-member): the wipe took the entry with it.
                    CallEnd.Wiped -> CallEnd.Wiped
                    else -> finish(retired)
                }
            }
            is OutboxCall.Landed -> {
                landed()
                // Landed before (an answer lost): whatever it left owed goes now, as after a send.
                return if (fillDueGrants(summary)) CallEnd.Wiped else CallEnd.Landed
            }
            is OutboxCall.Superseded -> return finish(CallEnd.Stale)
        }
        val answer = api.sendCall(groupId, route, body)
        when (outboxStep(answer.status.toUShort(), answer.code)) {
            OutboxStep.LANDED -> {
                landed()
                // A call owing more grants than fit carried a full 256: the rest go now, on route 22.
                if (fullOfGrants(body) && fillDueGrants(summary)) return CallEnd.Wiped
                return CallEnd.Landed
            }
            OutboxStep.RESEND -> {
                // The same bytes again, a few times now, then at the next open.
                if (++resends >= RESENDS) return CallEnd.Pending(words(answer, first))
                resendPause(RESEND_DELAY_MS * resends)
            }
            OutboxStep.REBUILD -> {
                // A folder the call rotates moved (a walk running, an epoch overtaken, its top folder or a document changed):
                // gathered again and the call's rotations made again under the same keys and roster, kept, then sent.
                if (++fixes > 3) return CallEnd.Pending(words(answer, first))
                when (val rebuilt = rebuildKept(summary, current, route, body, answer)) {
                    is Rebuilt.Kept -> current = rebuilt.kept
                    is Rebuilt.Unsent -> return CallEnd.Pending(rebuilt.words)
                    Rebuilt.Wiped -> return CallEnd.Wiped
                }
            }
            OutboxStep.SEND_GRANTS -> {
                if (++fixes > 3) return CallEnd.Pending(GRANTS_DUE)
                when (val granted = sendGrants(summary, answer.data)) {
                    Granted.Sent -> {}
                    is Granted.Unsent -> return CallEnd.Pending(granted.words)
                    Granted.Wiped -> return CallEnd.Wiped
                }
            }
            OutboxStep.STALE -> {
                finish(CallEnd.Stale)
                syncRevised(summary)
                return CallEnd.Stale
            }
            OutboxStep.MEMBERSHIP_MOVED -> {
                val end = finish(CallEnd.Refused(words(answer, first), answer.code, answer.data, answer.message))
                syncRevised(summary)
                return end
            }
            OutboxStep.REFUSED -> {
                val end = finish(CallEnd.Refused(words(answer, first), answer.code, answer.data, answer.message))
                if (answer.code == "forbidden") syncRevised(summary)
                return end
            }
            OutboxStep.WIPED -> {
                // As every not-member: two-phase, its outcome (finished, or refused with a guard not stored) published.
                removedNow(groupId)
                return CallEnd.Wiped
            }
        }
    }
}

/*
 * What an admission withheld from the server came to, without sending it: its person still waits, so it never landed and is dropped; or they
 * don't, and the member list says whether it had (retireOrphan). Null while a read gets no answer: it stays, withheld.
 */
private fun FamilySync.settleWithheld(summary: GroupSummary, route: ChainRoute): CallEnd? {
    val person = (route as? ChainRoute.Admit)?.userId ?: return CallEnd.Stale
    return try {
        if (waiting(summary.id, person)) CallEnd.Stale else retireOrphan(summary, route)
    } catch (error: Exception) {
        if (error is NotAuthenticated || (error is GroupsApiError && error.isNotMember)) throw error
        null
    }
}

/*
 * An admission held for keys this phone no longer pins (OtherKeys) whose person no longer waits to join, per reads that
 * answered: they joined (in the family's member list now: the admission's end is in place, said by the list), or were
 * turned down or went (said as an admission that wasn't sent, in its approved words). Retired with that end (finish deletes
 * it), so a held entry nobody can drop (its waiting row is gone) never holds every later change back. Null keeps it held:
 * they still wait (their row offers Drop it and let them in), or a read didn't answer. Definite answers are never swallowed:
 * route 16's not-member is thrown (notMemberLetsGo wipes and publishes), a sync that let go of the family is Wiped, and a
 * lost session is thrown.
 */
private fun FamilySync.retireOrphan(summary: GroupSummary, route: ChainRoute): CallEnd? {
    val userId = (route as? ChainRoute.Admit)?.userId ?: return null
    val waiting = try {
        api.pending(summary.id)
    } catch (error: Exception) {
        if (error is NotAuthenticated || (error is GroupsApiError && error.isNotMember)) throw error
        return null
    }
    if (waiting.any { it.userId.equals(userId, ignoreCase = true) }) return null
    val view = when (val state = syncRevised(summary).state) {
        is FamilyState.Accepted -> state.view
        FamilyState.Wiped -> return CallEnd.Wiped
        else -> return null
    }
    return if (view.members.any { it.userId.equals(userId, ignoreCase = true) }) CallEnd.Landed else CallEnd.Stale
}

/*
 * The refusals of a removal's calls that end the call but not the removal (the outcome table's "goes on"): `left-due`
 * (someone else left and is marked left first, then the removal is made again), `busy` (a plan's lock, for a moment) and
 * `unsupported` (HushOS has to be updated first). Every other refusal is the removal's end. The rest of the server's answers never reach a refusal: no answer, 5xx, 408,
 * 429, `signed-out` and `rate-limited` resend; `grants-due` posts grants; `rotating`, `epoch-stale`, `root-moved` and
 * `document-stale` rebuild; `stale` is overtaken; `not-member` is the account's removal.
 */
internal fun removalGoesOn(code: String?): Boolean = code == "left-due" || code == "busy" || code == "unsupported"

/*
 * The same for a removal nobody waits on: the family or a folder of it moved meanwhile, or somebody else has something to
 * finish first. What its sheet would answer with "Try again" is tried again at the next open, for as long as it may go on
 * (tooLongAgo), and held to the membership confirmed.
 */
internal fun removalWaits(code: String?): Boolean = removalGoesOn(code) || code in setOf("stale", "members-changed", "succession-due", "no-seal",
    "grants-due", "rotating", "not-rotating", "epoch-stale", "root-moved", "document-stale", "area-moved")

/* A settings read that may pass next time. */
private fun settingsUnavailable(error: Exception): Boolean = FamilySync.mayPass(error)

/* Whom a call is about: the person let in, whose roles change, or who is removed. */
internal fun personOf(route: ChainRoute?): String? = when (route) {
    is ChainRoute.Admit -> route.userId
    is ChainRoute.Member -> route.userId
    is ChainRoute.Remove -> route.userId
    else -> null
}

/*
 * The same call's route: an admission, a role change or a removal of the same person, a key replacement or deletion of the
 * same folder, or marking the departed left.
 */
private fun sameRoute(a: ChainRoute, b: ChainRoute): Boolean = when {
    a is ChainRoute.Admit && b is ChainRoute.Admit -> a.userId.equals(b.userId, ignoreCase = true)
    a is ChainRoute.Member && b is ChainRoute.Member -> a.userId.equals(b.userId, ignoreCase = true)
    a is ChainRoute.Remove && b is ChainRoute.Remove -> a.userId.equals(b.userId, ignoreCase = true)
    a is ChainRoute.Rotation && b is ChainRoute.Rotation -> a.workspaceId.equals(b.workspaceId, ignoreCase = true)
    a is ChainRoute.Delete && b is ChainRoute.Delete -> a.workspaceId.equals(b.workspaceId, ignoreCase = true)
    a is ChainRoute.Rosters && b is ChainRoute.Rosters -> true
    a is ChainRoute.Takeover && b is ChainRoute.Takeover -> true
    else -> false
}

internal fun OutboxCall.route(): ChainRoute = when (this) {
    is OutboxCall.Send -> route
    is OutboxCall.Hold -> route
    is OutboxCall.Landed -> route
    is OutboxCall.Superseded -> route
}

/* The web's grants-due words: a member still lacks a folder's keys, and the call waits for them. */
private const val GRANTS_DUE = "A folder isn’t ready for everyone yet. Try again in a moment."

private const val KEYS_UNREAD = "HushOS couldn’t load everyone’s keys. Try again."

private sealed interface Granted {
    data object Sent : Granted
    /* Not all posted: the call stays kept, with why. */
    data class Unsent(val words: String) : Granted
    /* Route 22 answered not-member: let go of as every removal (removedNow). */
    data object Wiped : Granted
}

/*
 * Route 22's grants a call was told it owes (`grants-due`'s `missing`), sealed by the core and posted in order. Every
 * owed grant or none: a row the answer doesn't name whole, or a member whose key route 6 doesn't serve, posts nothing.
 */
/* Route 22's cap, as the core cuts a roster call's grants to it (MAX_GRANTS_PER_CALL). */
internal const val MAX_GRANTS_PER_CALL = 256

/* Whether a call's body carried as many grants as fit: owed more, it left the rest for route 22. */
private fun fullOfGrants(body: String): Boolean =
    runCatching { (JSONObject(body).optJSONArray("grants")?.length() ?: 0) >= MAX_GRANTS_PER_CALL }.getOrDefault(false)

/*
 * The grants route 3 says are owed (`due.grants`), filled on route 22 as a grants-due answer's are (the web's fillGrants):
 * after a call that carried a full 256 or landed unseen, and in the due pass. True when this account turned out not to be
 * in the family any more (route 22's not-member, let go of as every removal is); a not-member from route 3 or 6 is thrown
 * for the turn's notMemberLetsGo. Otherwise best effort: what isn't filled now stays due, for the next pass or the next
 * call's grants-due. A lost session and a cancelled turn go on as they would anywhere.
 */
internal fun FamilySync.fillDueGrants(summary: GroupSummary, read: List<GroupDetail.Due.Owed>? = null): Boolean {
    try {
        // `read`: route 3's grants as the caller just read them; otherwise read here.
        val owed = read ?: api.group(summary.id).due?.grants.orEmpty()
        if (owed.isEmpty()) return false
        val kems = fetchIdentities(summary.id)
        fun send(some: List<GroupDetail.Due.Owed>): Granted? = try {
            val missing = org.json.JSONArray(some.map { JSONObject().put("workspaceId", it.workspaceId).put("userId", it.userId) })
            sendGrants(summary, JSONObject().put("missing", missing), kems)
        } catch (_: com.hushos.core.CoreException) { null }
        // One of them can't be given theirs here (the list doesn't name their new keys yet): the others don't wait for it.
        val all = send(owed)
        if (all != null && all != Granted.Unsent(KEYS_UNREAD)) return all == Granted.Wiped
        val people = owed.groupBy { it.userId.lowercase() }.values
        return people.size > 1 && people.any { send(it) == Granted.Wiped }
    } catch (failed: Exception) {
        if (failed is com.hushos.app.data.drive.NotAuthenticated || failed is kotlinx.coroutines.CancellationException ||
            (failed is GroupsApiError && failed.isNotMember)) throw failed
        return false
    }
}

private fun FamilySync.sendGrants(summary: GroupSummary, data: JSONObject?, read: Map<String, MemberIdentity>? = null): Granted {
    val groupId = summary.id
    val missing = data?.optJSONArray("missing") ?: return Granted.Unsent(GRANTS_DUE)
    val rows = (0 until missing.length()).map { missing.optJSONObject(it) ?: return Granted.Unsent(GRANTS_DUE) }
    if (rows.isEmpty()) return Granted.Unsent(GRANTS_DUE)
    val kems = read ?: fetchIdentities(groupId)
    val owed = rows.map { row ->
        val user = row.optString("userId").lowercase()
        val workspace = row.optString("workspaceId")
        if (user.isEmpty() || workspace.isEmpty()) return Granted.Unsent(GRANTS_DUE)
        val kem = kems[user]?.identity?.kemPublicKey ?: return Granted.Unsent(KEYS_UNREAD)
        OwedGrant(workspace, user, kem)
    }
    repeat(2) { round ->
        val signer = vault.listedIdentity(groupId)
        when (val calls = ledger.grantsBody(vault.ownIdentities(), signer, groupId, owed)) {
            is GrantsCall.Grants -> {
                for (request in calls.requests) {
                    val answer = api.postGrants(groupId, request.workspaceId, request.body)
                    if (answer.status in 200..299) continue
                    if (answer.status == 404 && answer.code == "not-member") {
                        removedNow(groupId)
                        return Granted.Wiped
                    }
                    return Granted.Unsent(callWords(answer, null, summary.name))
                }
                return Granted.Sent
            }
            // The chain or a folder isn't open here: synced once, then asked again.
            GrantsCall.SyncFirst, GrantsCall.OpenFoldersFirst -> if (round == 0) syncRevised(summary)
        }
    }
    return Granted.Unsent(GRANTS_DUE)
}

/*
 * Whatever the outbox holds for the family, sent again as it is (the web's resumeOutbox), at every open of a family this
 * account manages: a send that got no answer before a lock, a kill or a relaunch finishes here, never signed again.
 * Each entry's end, by its outbox id. Then a handover the app stopped in the middle of is finished (`handed` is told how
 * it ended, before its record goes).
 */
fun FamilySync.resumeOutbox(summary: GroupSummary, names: (String) -> String? = { null }, told: (ChainRoute?, CallEnd) -> Unit = { _, _ -> },
    handed: (String, RoleEnd) -> Unit = { _, _ -> }, continued: (FamilyOutbox.Removal, RemovalEnd) -> Unit = { _, _ -> }): Map<String, CallEnd> = exclusive(summary.id) {
    val ends = LinkedHashMap<String, CallEnd>()
    // Found out of the family on the way, whatever asked: who resumed it reads nothing more of it.
    notMemberLetsGo(summary.id, { ends.also { ends["wiped"] = CallEnd.Wiped } }) {
        for (kept in outbox.list(userId, summary.id)) {
            val end = sendKept(summary, kept, names = names, told = told)
            ends[kept.outboxId] = end
            if (end == CallEnd.Wiped) return@notMemberLetsGo ends
        }
        finishHandover(summary, names, handed)
        // Removals stopped part way go on, once nothing is kept unresolved (each is staged through the same gate).
        if (outbox.list(userId, summary.id).isEmpty()) continueRemovals(summary, names, continued)
        ends
    }
}

/*
 * A handover kept on this device whose calls are no longer waiting: billing given and still held here, so this account
 * lets go of it now; given and let go of, or never given (its refusal was said with its call), and the record goes.
 */
private fun FamilySync.finishHandover(summary: GroupSummary, names: (String) -> String?, handed: (String, RoleEnd) -> Unit) {
    val groupId = summary.id
    val kept = outbox.handover(userId, groupId) ?: return
    // Nothing new while any change is kept unresolved here (the staging gate would refuse it): the record waits for the next open.
    if (outbox.list(userId, groupId).isNotEmpty()) return
    val to = kept.to
    // Its first call (or a change for them kept before it) still waits for an answer: the next open goes on.
    val waiting = outbox.list(userId, groupId).any { kept ->
        // One the core can't open was said lost by the loop above; anything else is passed on.
        val read = try { ledger.outboxOpen(groupId, kept.outboxId, userId, kept.entry) } catch (_: CoreException.Sealed) { return@any false }
        personOf(read.route()).equals(to, ignoreCase = true)
    }
    if (waiting) return
    val view = (syncRevised(summary).state as? FamilyState.Accepted)?.view ?: return
    fun bills(id: String) = view.members.any { it.userId.equals(id, ignoreCase = true) && "billing" in it.roles }
    val first = names(to) ?: "They"
    val end = when {
        // Let go of already (here or on another device): done.
        !bills(userId) -> { outbox.clearHandover(userId, groupId); return }
        bills(to) -> stepDown(summary, to, first, names)
        // Billing never staged for them (a change for them was still waiting): the handover goes on from its start.
        !kept.staged -> giveThenStepDown(summary, to, first, names)
        // Staged and ended without landing: its refusal was said with its call.
        else -> { outbox.clearHandover(userId, groupId); return }
    }
    // Told whatever it came to, pending included (billing may have landed before the last step went unanswered): the
    // page reads the family again. A pending one keeps its record for the next open.
    handed(to, end)
    if (end is RoleEnd.Pending || end is RoleEnd.Waiting) return
    if (end != RoleEnd.Wiped) outbox.clearHandover(userId, groupId)
}

/*
 * `body`, with a not-member answer from any of its reads (route 3, 6, 8 or 16) let go of as every removal is
 * (removedNow: two-phase, published to the screens), then `wiped`.
 */
internal fun <T> FamilySync.notMemberLetsGo(groupId: String, wiped: () -> T, body: () -> T): T = try {
    body()
} catch (error: GroupsApiError) {
    if (!error.isNotMember) throw error
    removedNow(groupId)
    wiped()
}

/*
 * Let them in (the web's letInWithoutWords, 6.8): the newcomer pinned first-seen when this account holds no pin of them,
 * then the admission signed over that pin by the core (with the roles their invitation's signed statement gives on the
 * committed member list, and the family's key sealed to a new manager in the same call; none asked for here), kept, and sent. A kept Let them in for
 * them goes first; one kept for their keys before a change is held (KeptOther) until dropped on the person's say. A
 * `stale` answer is dropped and signed again over the winner, three times at most.
 *
 * `shown`: the roles the Let them in dialog said their invitation gives (null: nothing was said, so nothing to hold it to).
 * Each newly staged admission is read back before it is kept (the outbox's first write): one that gives them other roles
 * than the person was shown (the invitation, the member list or the clock changed in between) is never written, so no stop
 * or resume can send it, and is said (`invitationChanged`). A kept one goes again as it was signed, unless it gives them
 * other roles than shown now: then it is dropped unsent, and one is signed for what was shown.
 */
fun FamilySync.letIn(summary: GroupSummary, person: PendingPerson, shown: List<GroupRole>? = null): LetIn {
    val groupId = summary.id
    val first = firstNameOf(person.name)
    // Written against everything kept for them before anything is asked of the server: one held for now too (their contact was
    // removed, so it is sealed to keys this account doesn't hold), which adding them below makes sendable. A failure or a stop
    // from here on leaves nothing a resume sends with other roles.
    if (shown != null) exclusive(groupId) {
        for (kept in outbox.list(userId, groupId)) {
            // One the core can't open is never sent (sendKept says it lost); any other failure stops here, nothing asked.
            val read = try { ledger.outboxOpen(groupId, kept.outboxId, userId, kept.entry) } catch (_: CoreException.Sealed) { continue }
            if (sameRoute(read.route(), ChainRoute.Admit(person.userId.lowercase()))) outbox.confirm(userId, groupId, kept.outboxId, shown.mapTo(HashSet()) { it.name })
        }
    }
    // Pinned first, outside the family's turn (it saves the settings): first-seen, or the pin held already.
    when (val added = vault.addContact(person.email, writer = person.userId, firstSeen = "family")) {
        is Added.Changed -> return LetIn.Changed(added.change)
        else -> {}
    }
    return exclusive(groupId) {
        notMemberLetsGo(groupId, { LetIn.Wiped }) { admitInTurn(summary, person, first, shown) }
    }
}

/* Words for an admission dropped unsent because it gives other roles than the dialog said. */
fun invitationChanged(first: String) = "$first’s invitation changed. Open Let them in again."

/* The roles a staged call's member list gives `userId` (its roster statement read back), none when it doesn't name them. */
internal fun stagedRoles(body: String, userId: String): Set<GroupRole> {
    val statement = base64urlDecode(JSONObject(body).getJSONObject("roster").getString("statement"))
    return com.hushos.core.rosterParse(statement).members.firstOrNull { it.userId.equals(userId, ignoreCase = true) }?.roles.orEmpty().toSet()
}

private fun FamilySync.admitInTurn(summary: GroupSummary, person: PendingPerson, first: String, shown: List<GroupRole>?): LetIn {
    val groupId = summary.id
    // An earlier Let them in for them, kept: sent as it is, or held, before anything new is signed. Only a definite
    // `stale` (or its roster overtaken) lets a new one be signed; one still unanswered stays the only one.
    for (kept in outbox.list(userId, groupId)) {
        when (val end = sendKept(summary, kept, only = ChainRoute.Admit(person.userId.lowercase()), names = { first })) {
            CallEnd.Other, CallEnd.Stale -> {}
            CallEnd.Withheld -> return LetIn.Refused("Couldn’t check ${summary.name}. Try again.")
            CallEnd.Landed -> if (!waiting(groupId, person.userId)) return LetIn.Landed
            is CallEnd.Pending -> return LetIn.Pending(end.reason)
            is CallEnd.Refused -> return LetIn.Refused(end.words)
            CallEnd.OtherKeys -> return LetIn.KeptOther
            CallEnd.Wiped -> return LetIn.Wiped
        }
    }
    repeat(3) {
        when (val built = stageAdmit(summary, person.userId, first, shown)) {
            is Staged.Refused -> return LetIn.Refused(built.words)
            // An admission always changes the member list: never met here, and the core's words are said if it ever is.
            Staged.Unchanged -> return LetIn.Refused(UNCHANGED)
            Staged.Wiped -> return LetIn.Wiped
            Staged.Waiting -> return LetIn.Refused(earlierWaiting(summary.name))
            is Staged.Call -> when (val end = sendKept(summary, built.kept, names = { first })) {
                CallEnd.Landed -> return LetIn.Landed
                is CallEnd.Pending -> return LetIn.Pending(end.reason)
                is CallEnd.Refused -> return LetIn.Refused(end.words)
                CallEnd.OtherKeys, CallEnd.Other, CallEnd.Withheld -> return LetIn.KeptOther
                CallEnd.Wiped -> return LetIn.Wiped
                // Dropped and synced by the outbox: signed again over the new head. No longer waiting is not let in:
                // another manager may have turned them down meanwhile. Only their active entry on the synced member
                // list is a landing.
                CallEnd.Stale -> if (!waiting(groupId, person.userId)) {
                    return when (val now = admittedNow(summary, person.userId)) {
                        Admitted.Yes -> LetIn.Landed
                        Admitted.No -> LetIn.Refused("$first isn’t waiting to join any more.")
                        Admitted.Wiped -> LetIn.Wiped
                        // The member list couldn't be read: neither let in nor turned down is known.
                        is Admitted.Unknown -> LetIn.Refused(now.words)
                    }
                }
            }
        }
    }
    return LetIn.Refused("${summary.name} keeps changing. Try again in a moment.")
}

/* Whether an admission may not be sent: its member list, as it would go, gives its person other roles than were confirmed since. */
private fun withheld(read: OutboxCall, confirmed: Set<String>?): Boolean {
    val person = ((read as? OutboxCall.Send)?.route as? ChainRoute.Admit)?.userId ?: return false
    return confirmed != null && stagedRoles((read as OutboxCall.Send).body, person).mapTo(HashSet()) { it.name } != confirmed
}

/* Whether they are in the family now, as a sync read it: only a member list read whole says yes or no. */
private sealed interface Admitted {
    data object Yes : Admitted
    data object No : Admitted
    data object Wiped : Admitted
    data class Unknown(val words: String) : Admitted
}

/* The family synced now: their active entry (let in, by this phone or another manager), none, or a sync that didn't read. */
private fun FamilySync.admittedNow(summary: GroupSummary, userId: String): Admitted = when (val state = syncRevised(summary).state) {
    is FamilyState.Accepted -> if (state.view.members.any { it.userId.equals(userId, ignoreCase = true) }) Admitted.Yes else Admitted.No
    FamilyState.Wiped -> Admitted.Wiped
    else -> Admitted.Unknown("Couldn’t check ${summary.name}. Try again.")
}

/* Whether they are still waiting to join (route 16): one let in meanwhile, by another manager or an earlier send, isn't. A read that fails throws. */
private fun FamilySync.waiting(groupId: String, userId: String): Boolean =
    api.pending(groupId).any { it.userId.equals(userId, ignoreCase = true) }

internal sealed interface Staged {
    /* `replaced`: workspace documents a rotation couldn't open and carried on empty (the core says which). */
    class Call(val kept: FamilyOutbox.Kept, val replaced: List<com.hushos.core.ReplacedDocument> = emptyList()) : Staged
    /* `retry`: nothing definite was said (the family couldn't be checked, its key isn't open yet, it kept changing): a promise waits. */
    class Refused(val words: String, val retry: Boolean = false, val continueFirst: Boolean = false) : Staged
    /* Nothing to change: they already have, or don't have, the role. */
    data object Unchanged : Staged
    data object Wiped : Staged
    /* A change kept here earlier is still unresolved: nothing new is staged over it (it would overtake it unseen). */
    data object Waiting : Staged
}

/* A change asked for while an earlier one waits for an answer: refused, nothing kept for it, nothing promised. */
internal fun earlierWaiting(family: String) = "An earlier change is still being sent. Try again soon."

/* The core's words for the refusal a role change answers differently (roster_calls.rs). */
internal const val UNCHANGED = "That doesn’t change their roles."
/* The core's refusal of a signature with keys the member list doesn't name (STALE_ENTRY), never said as it is. */
internal const val STALE_ENTRY = "Your entry on the family’s member list is not your current keys. Fold in your new keys first."
/* The same for members' new keys: the list names everyone's already. */
/* The core's refusal to seal to keys other than the ones an entry names (NOT_LISTED). */
private const val NOT_LISTED = "This person’s keys are not the ones on the group’s member list."
private const val KEYS_UNCHANGED = "Everyone’s keys are up to date."

/* A refusal staging met before anything was signed, in its words. */
internal open class StageRefused(val words: String) : Exception(words)

/* The same where someone's account changed and no signed link leads to their new keys: only a manager's Continue goes on. */
internal fun GroupDetail.changedWords(people: Set<String>) = accountChanged(people.singleOrNull()?.let { id ->
    members.firstOrNull { it.userId.equals(id, ignoreCase = true) }?.name?.let(::shownName)?.let(::firstNameOf)
})

internal class ContinueFirst(words: String) : StageRefused(words)

/*
 * A roster call built by the core (the web's stageLocked): the family synced first in this turn, so the call builds on
 * the head the server has, and route 3's head checked against the chain that sync accepted (another manager's change
 * since: synced and staged again). Then every member's ML-KEM key (route 6), the group key's seal opened when the core
 * asks (route 8), and `build` given the head's revision. Kept in the outbox before anything is sent. Members' new keys go
 * on the list before it (`listNewKeys`), unless the call takes them itself (`listsKeys`).
 */
internal fun FamilySync.stageCall(summary: GroupSummary, beforeKept: (outboxId: String) -> Unit = {}, operation: RoleOperation? = null,
    vet: (com.hushos.core.StagedCall) -> String? = { null }, build: (view: FamilyView, revision: ULong, kems: Map<String, String>) -> RosterCall): Staged =
    stageOver(summary, beforeKept, operation, vet = vet) { view, revision, identities -> build(view, revision, identities.kems()) }

/* The ML-KEM keys of one answer of route 6, by lowercase user id. */
internal fun Map<String, MemberIdentity>.kems(): Map<String, String> = mapNotNull { (id, member) -> member.identity?.kemPublicKey?.let { id to it } }.toMap()

/* `stageCall` for a build that needs more of the members than those keys: the one answer of route 6 this call is made from. */
internal fun FamilySync.stageOver(summary: GroupSummary, beforeKept: (outboxId: String) -> Unit = {}, operation: RoleOperation? = null, listsKeys: Boolean = false,
    vet: (com.hushos.core.StagedCall) -> String? = { null }, build: (view: FamilyView, revision: ULong, identities: Map<String, MemberIdentity>) -> RosterCall): Staged {
    val groupId = summary.id
    // The outbox's one gate, for every roster call: whatever is kept for the family goes first, each as it was signed (what
    // it comes to is said: takeKeptEnds). If anything is still unresolved, nothing new is staged: a new roster would overtake
    // it, and its next resume would drop it as superseded, unseen.
    for (kept in outbox.list(userId, groupId)) {
        if (sendKept(summary, kept, saysLater = true) == CallEnd.Wiped) return Staged.Wiped
    }
    if (outbox.list(userId, groupId).isNotEmpty()) return Staged.Waiting
    // The family key's version opened here: another manager may change it before the next round.
    var keyOpened: ULong? = null
    var listed = listsKeys
    repeat(5) {
        val view = when (val state = syncRevised(summary).state) {
            is FamilyState.Accepted -> state.view
            FamilyState.Wiped -> return Staged.Wiped
            // No answer is not a refusal: nothing was signed, and whatever waits on this (a handover) waits on.
            is FamilyState.Failed -> if (state.again) throw FamilyFailure(state.words, unanswered = true) else return Staged.Refused(state.words, retry = true)
            else -> return Staged.Refused("Couldn’t check ${summary.name}. Try again.", retry = true)
        }
        // The members' keys, asked for beside the head: a read of the server alone, on a thread of its own, since each
        // round trip one after another is what a person waits on. The head decides first; the pins stay on this thread.
        val identitiesRead = java.util.concurrent.CompletableFuture.supplyAsync({ fetchIdentities(groupId) }, FamilySync.reads)
        val head = api.group(groupId)
        val headVersion = head.headVersion ?: return Staged.Refused("Couldn’t check ${summary.name}. Try again.", retry = true)
        val revision = head.revision ?: return Staged.Refused("Couldn’t check ${summary.name}. Try again.", retry = true)
        val headKeyVersion = head.headKeyVersion ?: return Staged.Refused("Couldn’t check ${summary.name}. Try again.", retry = true)
        if (headVersion != view.rosterVersion.toLong() || headKeyVersion != view.groupKeyVersion.toLong()) return@repeat
        val identities = try {
            identitiesRead.get()
        } catch (failed: java.util.concurrent.ExecutionException) {
            throw failed.cause ?: failed
        }
        val owing = if (manages(view, userId)) head.managersDue else null
        val newKeys = if (listed || owing == null) emptyList() else newKeysCalls(groupId, owing)
        if (newKeys.isNotEmpty()) {
            when (listNewKeys(summary, newKeys)) {
                ListingStop.WIPED -> return Staged.Wiped
                ListingStop.WAITING -> return Staged.Waiting
                ListingStop.AGAIN -> {}
                null -> listed = true
            }
            return@repeat
        }
        // Whatever comes of this call, whoever Continue is for is known from the very list and keys it is made from.
        if (owing != null) lookForUnlinked(groupId, view, identities)
        if (!listsKeys && owing != null) {
            val asked = heldUpBy(groupId, owing)
            if (asked.isNotEmpty()) return Staged.Refused(head.changedWords(asked), continueFirst = true)
        }
        // The ledger reads this account's contact pins from the settings it was handed last.
        vault.familyPin(groupId)
        val call = try {
            build(view, revision.toULong(), identities)
        } catch (refused: StageRefused) {
            return Staged.Refused(refused.words, continueFirst = refused is ContinueFirst)
        } catch (refused: CoreException) {
            return when (refused.message) {
                UNCHANGED, KEYS_UNCHANGED -> Staged.Unchanged
                // It seals to somebody whose new keys the list doesn't name, and can't before Continue, or their removal.
                NOT_LISTED -> {
                    val changed = owing?.foldIn.orEmpty().toSet()
                    if (removing(groupId).any { it in changed }) return Staged.Waiting
                    val asked = accountsChanged(groupId)
                    if (asked.isEmpty()) Staged.Refused(FamilyWords.error(refused)) else Staged.Refused(head.changedWords(asked), continueFirst = true)
                }
                else -> Staged.Refused(FamilyWords.error(refused))
            }
        } finally {
            vault.linksSeen.raise(this.userId, ledger.linksReadHere())
        }
        when (call) {
            is RosterCall.Staged -> {
                val waited = owing?.let { keepsWaiting(it, call.call) }.orEmpty()
                if (waited.isNotEmpty()) {
                    val asked = accountsChanged(groupId, owing!!, waited)
                    if (asked.isEmpty()) return Staged.Refused("Something went wrong. Try again in a moment.", retry = true)
                    return Staged.Refused(head.changedWords(asked), continueFirst = true)
                }
                // Judged before anything is written (`vet`'s words refuse it): a call refused here never exists to resend.
                vet(call.call)?.let { return Staged.Refused(it) }
                // Whatever the entry belongs to is linked to it first (a removal's intent): never an entry nothing ends with it.
                beforeKept(call.call.outboxId)
                // Documents it carried on empty are marked for a read-again before the entry exists: never sendable unchecked.
                outbox.put(this.userId, groupId, call.call.outboxId, call.call.entry,
                    call.call.replaced.takeIf { it.isNotEmpty() }?.let { FamilyOutbox.Recheck(emptySet(), it) }, operation?.wire)
                // The lists of shares its rotations replace: their marks are this device's once the call lands.
                holdCarries(call.call.outboxId, call.call.carries)
                return Staged.Call(FamilyOutbox.Kept(call.call.outboxId, call.call.entry, operation?.wire), call.call.replaced)
            }
            // Synced at the top of the next round.
            RosterCall.SyncFirst, RosterCall.OpenFoldersFirst -> {}
            // Asked only by the calls that take members' new keys, which answer it in their own words (takeNewKeys).
            is RosterCall.NeedsCheck -> return Staged.Refused(accountChanged(null))
            RosterCall.OpenKeyFirst -> {
                if (keyOpened == view.groupKeyVersion) return Staged.Refused("Another manager needs to open the family first. Try again later.", retry = true)
                // One of a later key is taken in by the sync at the top of the next round.
                if (openGroupKey(groupId, identities)) keyOpened = view.groupKeyVersion
            }
        }
    }
    return Staged.Refused("${summary.name} keeps changing. Try again in a moment.", retry = true)
}

/*
 * The admission: staged as every call is, with their keys and invitation as route 16 serves them now (a row drawn before
 * their account changed and this phone's Continue holds the old ones). Roles are never asked for here: the core applies
 * only what their invitation's signed statement gives on the committed member list (and seals the family's key to a new
 * manager in the same call); one that doesn't check out admits a plain member.
 */
private fun FamilySync.stageAdmit(summary: GroupSummary, userId: String, first: String, shown: List<GroupRole>?): Staged = stageCall(summary,
    // Read back before the outbox's first write: other roles than the dialog said, and it is never kept, never sent.
    vet = { staged -> invitationChanged(first).takeIf { shown != null && stagedRoles(staged.body, userId) != shown.toSet() } }) { _, revision, kems ->
    val waiting = api.pending(summary.id).firstOrNull { it.userId.equals(userId, ignoreCase = true) }
        ?: throw StageRefused("$first isn’t waiting to join any more.")
    val served = waiting.identity ?: throw StageRefused("HushOS couldn’t load everyone’s keys. Try again.")
    val identities = waiting.invitation?.let { fetchIdentities(summary.id) }
    // The clock read here, in the family's turn, after the sync and any key opening, right before the core judges the
    // statement's expiry: never when the dialog opened or before the turn was taken.
    val invitation = identities?.let { admitInvitation(waiting, it, now().epochSecond.toULong()) }
    ledger.admitBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, userId.lowercase(), served,
        emptyList(), invitation, kems)
}

/*
 * The invitation `person` accepted, as the core takes it for Let them in: route 16's id and signed statement, the inviter's
 * ML-DSA key as route 6 serves it, their address as the page shows it, and this device's clock (`now`, whole seconds: a
 * statement past its signed expiry gives no roles). Null with no signed invitation, or no inviter to check it against
 * (their account is gone): they are let in as a plain member.
 */
internal fun admitInvitation(person: PendingPerson, identities: Map<String, MemberIdentity>, now: ULong): AdmitInvitation? {
    val invitation = person.invitation ?: return null
    val inviter = invitation.invitedBy?.lowercase() ?: return null
    val mlDsa = identities[inviter]?.identity?.mlDsaPublicKey ?: return null
    return AdmitInvitation(invitation.id.lowercase(), invitation.statement, invitation.signature, mlDsa, person.email, now)
}

/*
 * What Let them in will give `person`, as this device checks their invitation's statement on the member list it committed
 * (the web's invitedRolesFor): the roles it gives, none without a signed invitation. A statement that doesn't check out
 * (signed by no manager here, for another family, invitation or address, changed since, or past its expiry) gives none: they go in as a
 * plain member, nothing alarming is said, and it is logged as the integrity failure it is. The admission checks it again.
 */
fun FamilySync.invitedRoles(groupId: String, person: PendingPerson): List<GroupRole> {
    if (person.invitation == null) return emptyList()
    val identities = notMemberWipes(groupId) { fetchIdentities(groupId) }
    val invitation = admitInvitation(person, identities, now().epochSecond.toULong()) ?: return emptyList()
    return ledger.invitedRoles(groupId, invitation) ?: run {
        runCatching { android.util.Log.w("HushOSFamilies", "an invitation’s statement did not check out on this device: let in as a plain member (invitation ${invitation.invitationId})") }
        emptyList()
    }
}

/*
 * Whose Let them in a tapped "waiting to join" notice opens (the web's letInTarget): the person it names, or with none named
 * (an event from before it named anyone) whoever has waited longest and can be let in now (route 16 lists them oldest
 * first). Someone in another family can't be let in, so never opens. Null when the one named isn't waiting any more
 * (another manager let them in): the page shows as it is.
 */
fun letInTarget(pending: List<PendingPerson>, waiting: String?): PendingPerson? =
    if (waiting == null) pending.firstOrNull { !it.inFamily }
    else pending.firstOrNull { it.userId.equals(waiting, ignoreCase = true) && !it.inFamily }

/* What a role change or the organizer handover came to. */
sealed interface RoleEnd {
    data object Landed : RoleEnd
    /* No definite answer yet: kept on this phone, sent again at the next open. */
    data class Pending(val reason: String) : RoleEnd
    /* `retry`: nothing definite was said (Staged.Refused's, or the family kept changing): a removal keeps its intent. `code`: the server's. */
    data class Refused(val words: String, val retry: Boolean = false, val code: String? = null) : RoleEnd
    data object Wiped : RoleEnd
    /* An earlier change kept here is unresolved: nothing was staged (the outbox's gate), nothing kept for this one. */
    data class Waiting(val words: String) : RoleEnd
}

/*
 * Let them manage the family, or Stop them managing it (route 18, the core's roles_body): granting seals the family's
 * key to them; taking it away replaces the key in the same call (the succession) and seals the new one to every manager
 * who stays. Through the outbox as every roster call; no check of their words is asked first (the manager rule was dropped
 * 2026-12-01): Check it's {first} stays optional, in the member's menu.
 */
fun FamilySync.changeRole(summary: GroupSummary, userId: String, first: String, change: MembersRole): RoleEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { RoleEnd.Wiped }) {
        callFor(summary, userId, first, if (change == MembersRole.GRANT) RoleOperation.GRANT else RoleOperation.TAKE, unchangedIsDone = false) { revision, kems ->
            ledger.rolesBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, userId.lowercase(), change, kems)
        }
    }
}

/*
 * Make them the organizer (the web's handover): billing given to them, and once that landed and the family was synced,
 * let go of here. The handover is kept on this device before its first call, so one the app stopped in the middle of is
 * finished at the next open (resumeOutbox).
 */
fun FamilySync.handOver(summary: GroupSummary, to: String, first: String, names: (String) -> String? = { null }): RoleEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { RoleEnd.Wiped }) {
        // A handover to someone else still unfinished is settled first (its kept calls sent, its last step taken), never
        // replaced: two handovers under way could leave two organizers. One that is still waiting refuses this one.
        outbox.handover(userId, summary.id)?.takeIf { !it.to.equals(to, ignoreCase = true) }?.let { earlier ->
            val them = names(earlier.to) ?: "someone else"
            var settled: RoleEnd? = null
            for (kept in outbox.list(userId, summary.id)) {
                val read = try { ledger.outboxOpen(summary.id, kept.outboxId, userId, kept.entry) } catch (_: CoreException.Sealed) { continue }
                val about = personOf(read.route())
                if (about.equals(earlier.to, ignoreCase = true) || about.equals(userId, ignoreCase = true)) {
                    if (sendKept(summary, kept, names = names) == CallEnd.Wiped) return@notMemberLetsGo RoleEnd.Wiped
                }
            }
            finishHandover(summary, names) { _, end -> settled = end }
            if (outbox.handover(userId, summary.id) != null) return@notMemberLetsGo RoleEnd.Refused("Finish handing over to $them first.")
            if (settled == RoleEnd.Landed) return@notMemberLetsGo RoleEnd.Refused("$them is the organizer now.")
        }
        // Confirmed again for the same person: the record stays as it is (`staged` once billing's call is kept), so a kept
        // call later refused or overtaken is never taken for one never staged, and billing signed afresh at the next open.
        val created = outbox.handover(userId, summary.id)?.to?.equals(to, ignoreCase = true) != true
        if (created) outbox.markHandover(userId, summary.id, to)
        try {
            giveThenStepDown(summary, to, first, names)
        } catch (failed: Exception) {
            // A read before billing was staged threw (the screen says it couldn't change that): a record this attempt made and
            // never staged goes with it, so the next open never hands the organizer role over unasked. One that was there
            // already (a resumed or re-confirmed handover) stays as it was.
            if (created && outbox.handover(userId, summary.id)?.staged == false) {
                // Billing's call kept before its marker could be written (a full disk): staged in fact. Marked once more; if that
                // fails too, the entry's end marks it (sendKept). Gone only when no billing call of it was kept (or unknown: kept).
                if (runCatching { billingKept(summary.id, to) }.getOrDefault(true)) runCatching { outbox.markHandover(userId, summary.id, to, staged = true) }
                else outbox.clearHandover(userId, summary.id)
            }
            throw failed
        }
    }
}

/* Whether billing's call to `to` is kept here (an entry noted billing-to, about them): a handover with it is staged in fact. */
private fun FamilySync.billingKept(groupId: String, to: String): Boolean = outbox.list(userId, groupId).any { kept ->
    kept.operation == RoleOperation.BILLING_TO.wire &&
        runCatching { personOf(ledger.outboxOpen(groupId, kept.outboxId, userId, kept.entry).route()) }.getOrNull().equals(to, ignoreCase = true)
}

/*
 * Finish handing over to {first}: this account and they both hold billing (a handover whose second step was refused,
 * or never sent), and this account lets go of it now, as the handover's last step.
 */
fun FamilySync.finishHandingOver(summary: GroupSummary, to: String, first: String, names: (String) -> String? = { null }): RoleEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { RoleEnd.Wiped }) { stepDown(summary, to, first, names) }
}

/* Who else holds billing beside this account, on a member list where this account does too: a handover left half done. */
fun handoverToFinish(view: FamilyView, me: String): String? {
    val members = view.members
    if (members.none { it.userId.equals(me, ignoreCase = true) && "billing" in it.roles }) return null
    return members.firstOrNull { !it.userId.equals(me, ignoreCase = true) && "billing" in it.roles }?.userId
}

/*
 * The handover's two calls, its record kept: billing to them, the record marked staged once that call is kept, then this
 * account lets go of it. Pending (unanswered, or a change for them kept before it) keeps the record for the next open; a
 * refusal ends it.
 */
private fun FamilySync.giveThenStepDown(summary: GroupSummary, to: String, first: String, names: (String) -> String?): RoleEnd =
    when (val given = callFor(summary, to, first, RoleOperation.BILLING_TO, unchangedIsDone = true, waitsKept = true,
        // The member list itself on every attempt (a first one, a re-sign after `stale`, a resumed handover): while this
        // account and someone else hold billing, it goes to nobody else until that handover is finished. A handover left
        // half done here, or one another device made meanwhile, ends this one, refused.
        before = { view ->
            // Not the organizer any more (another device finished a handover meanwhile, or this one's earlier step down
            // just landed): billing is not this account's to give.
            if (view.members.none { it.userId.equals(userId, ignoreCase = true) && "billing" in it.roles }) {
                val now = view.members.firstOrNull { "billing" in it.roles }?.userId
                throw StageRefused("${now?.let(names) ?: "Someone else"} is the organizer now.")
            }
            handoverToFinish(view, userId)?.takeIf { !it.equals(to, ignoreCase = true) }?.let { other ->
                throw StageRefused("Finish handing over to ${names(other) ?: "them"} first.")
            }
        },
        onStaged = { outbox.markHandover(userId, summary.id, to, staged = true) }) { revision, kems ->
        ledger.handoverBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, Handover.To(to.lowercase()), kems)
    }) {
        RoleEnd.Landed -> stepDown(summary, to, first, names)
        is RoleEnd.Pending, RoleEnd.Wiped -> given
        else -> { outbox.clearHandover(userId, summary.id); given }
    }

/* The handover's second call: this account lets go of billing, someone else holding it now. */
private fun FamilySync.stepDown(summary: GroupSummary, to: String, first: String, names: (String) -> String?): RoleEnd {
    // Only in favour of the person it was handed to: on every freshly synced member list (a first attempt, a re-sign after
    // `stale`), they must still hold billing. Moved to someone else meanwhile (another device), this account stays the
    // organizer, and the person is told who holds it now.
    var moved: String? = null
    val end = callFor(summary, userId, first, RoleOperation.STEP_DOWN, unchangedIsDone = true, before = { view ->
        if (view.members.none { it.userId.equals(to, ignoreCase = true) && "billing" in it.roles }) {
            val now = view.members.firstOrNull { !it.userId.equals(userId, ignoreCase = true) && "billing" in it.roles }?.userId
            moved = now?.let { "${names(it) ?: "Someone else"} is the organizer now." } ?: ORGANIZER_FIRST
            throw StageRefused(moved!!)
        }
    }) { revision, kems ->
        ledger.handoverBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), summary.id, revision, Handover.StepDown, kems)
    }
    return when {
        end == RoleEnd.Landed -> { outbox.clearHandover(userId, summary.id); end }
        end is RoleEnd.Refused && moved != null -> { outbox.clearHandover(userId, summary.id); RoleEnd.Refused(moved!!) }
        end is RoleEnd.Refused -> { outbox.clearHandover(userId, summary.id); RoleEnd.Refused("$first is an organizer now, and so are you still: ${end.words}") }
        else -> end
    }
}

/* The core's and the web's words for letting go of billing while nobody else holds it (roster_calls.rs ORGANIZER_FIRST). */
private const val ORGANIZER_FIRST = "Make someone else the organizer first."

/*
 * Which change a kept role call makes. Every one of them (managing given or taken away, billing to someone, a step down)
 * goes to the person's `member` route, so the route alone can't tell an earlier call of theirs from this one.
 */
internal enum class RoleOperation(val wire: String) { GRANT("grant"), TAKE("take"), BILLING_TO("billing-to"), STEP_DOWN("step-down") }

/*
 * One role change of `person` sent through the outbox: an earlier one for them kept here goes first (an unanswered one
 * stays the only one), then the core's call is staged and sent, and signed again over another manager's win (`stale`).
 * The earlier one is this change's own only when it is the same `operation` (every role call of a person shares their
 * route): another one's end is never said as this one's. It ends (its words kept for the screens, `takeKeptEnds`) and this one
 * goes on; still unresolved, this one Waits, nothing staged, unless `waitsKept` (the handover's billing step, whose record
 * the next open goes on from once the earlier change lands), which is Pending.
 * A change that no longer changes anything after a landing or a win is done; `unchangedIsDone` says so from the start.
 */
internal fun FamilySync.callFor(summary: GroupSummary, person: String, first: String, operation: RoleOperation, unchangedIsDone: Boolean,
    waitsKept: Boolean = false, before: (FamilyView) -> Unit = {}, onStaged: () -> Unit = {}, beforeKept: (String) -> Unit = {},
    build: (ULong, Map<String, String>) -> RosterCall): RoleEnd {
    val route = ChainRoute.Member(person.lowercase())
    var moved = unchangedIsDone
    for (kept in outbox.list(userId, summary.id)) {
        if (kept.operation != operation.wire) {
            // Another change for them (or one kept before operations were noted): never this one's outcome.
            when (val end = sendKept(summary, kept, only = route, names = { first }, saysLater = true)) {
                // Landed or overtaken: the member list moved, so a request it already satisfies (Unchanged below) is done.
                CallEnd.Landed, CallEnd.Stale -> moved = true
                CallEnd.Other, CallEnd.Withheld, is CallEnd.Refused -> {}
                is CallEnd.Pending -> return if (waitsKept) RoleEnd.Pending(end.reason) else RoleEnd.Waiting(earlierWaiting(summary.name))
                CallEnd.OtherKeys -> return RoleEnd.Waiting(earlierWaiting(summary.name))
                CallEnd.Wiped -> return RoleEnd.Wiped
            }
            continue
        }
        when (val end = sendKept(summary, kept, only = route, names = { first })) {
            CallEnd.Other, CallEnd.Withheld -> {}
            CallEnd.Landed, CallEnd.Stale -> moved = true
            is CallEnd.Pending -> return RoleEnd.Pending(end.reason)
            is CallEnd.Refused -> return RoleEnd.Refused(end.words, retry = removalGoesOn(end.code), code = end.code)
            CallEnd.OtherKeys -> return RoleEnd.Refused(UNCHANGED)
            CallEnd.Wiped -> return RoleEnd.Wiped
        }
    }
    repeat(3) {
        val built = stageCall(summary, beforeKept, operation) { view, revision, kems ->
            before(view)
            build(revision, kems)
        }
        when (built) {
            is Staged.Refused -> return RoleEnd.Refused(built.words, built.retry, CONTINUE_FIRST.takeIf { built.continueFirst })
            Staged.Unchanged -> return if (moved) RoleEnd.Landed else RoleEnd.Refused(UNCHANGED)
            Staged.Wiped -> return RoleEnd.Wiped
            Staged.Waiting -> return RoleEnd.Waiting(earlierWaiting(summary.name))
            is Staged.Call -> when (val end = sendKept(summary, built.kept.also { onStaged() }, names = { first })) {
                CallEnd.Landed -> return RoleEnd.Landed
                is CallEnd.Pending -> return RoleEnd.Pending(end.reason)
                // Someone's leaving goes first, or a plan is busy for a moment: nothing definite (a removal's first step waits).
                is CallEnd.Refused -> return RoleEnd.Refused(end.words, retry = removalGoesOn(end.code), code = end.code)
                CallEnd.Wiped -> return RoleEnd.Wiped
                CallEnd.OtherKeys, CallEnd.Other, CallEnd.Withheld -> return RoleEnd.Refused(UNCHANGED)
                // Dropped and synced by the outbox: signed again over the new head.
                CallEnd.Stale -> moved = true
            }
        }
    }
    return RoleEnd.Refused("${summary.name} keeps changing. Try again in a moment.", retry = true)
}

/*
 * Route 8's seal of the family's group key, opened by the ledger and kept there: the seed never leaves it. False for one of a
 * later key than the member list's here: another manager changed it since the last sync.
 */
internal fun FamilySync.openGroupKey(groupId: String, identities: Map<String, MemberIdentity>): Boolean {
    val seal = try {
        api.keySeal(groupId)
    } catch (error: GroupsApiError) {
        if (error.code == "no-seal") throw FamilyFailure("Another manager needs to open the family first. Try again later.")
        throw error
    }
    if (acceptedChain(groupId)?.let { seal.groupKeyVersion > it.groupKeyVersion() } == true) return false
    val sealer = identities[seal.sealerUserId.lowercase()]?.takeIf { it.identity != null }
        ?: throw FamilyFailure("HushOS couldn’t load everyone’s keys. Try again.")
    ledger.openGroupKey(vault.ownIdentities(), groupId, seal, base64urlDecode(sealer.identity!!.mlDsaPublicKey),
        SignerHistory(sealer.identity, sealer.links), vault.identityEnvelope(seal.holderKeyVersion))
    return true
}

/*
 * The kept Let them in for someone whose account changed since it was made: dropped on the person's say (the web's
 * dropKeptAdmission), so they can be let in again over the keys this phone holds now.
 */
fun FamilySync.dropKeptAdmission(groupId: String, userId: String) = exclusive(groupId) {
    // Judged with the settings read afresh, as every read of the outbox is.
    vault.familyPin(groupId)
    for (kept in outbox.list(this.userId, groupId)) {
        // One the core can't open is left for the loss notice (sendKept); any other failure is passed on.
        val read = try { ledger.outboxOpen(groupId, kept.outboxId, this.userId, kept.entry) } catch (_: CoreException.Sealed) { continue }
        val admits = (read as? OutboxCall.Hold)?.route as? ChainRoute.Admit
        if (admits != null && admits.userId.equals(userId, ignoreCase = true)) outbox.delete(this.userId, groupId, kept.outboxId)
    }
}

private const val RESENDS = 3
private const val RESEND_DELAY_MS = 500L

/*
 * A manager's read or call outside the outbox whose not-member answer is let go of as every removal is (removedNow: the
 * family's keys, copies and outbox wiped, published to the screens), then thrown as it came, so the screen says it.
 */
internal fun <T> FamilySync.notMemberWipes(groupId: String, body: () -> T): T = try {
    body()
} catch (error: GroupsApiError) {
    if (error.isNotMember) removedNow(groupId)
    throw error
}

/*
 * Invite someone (route 11): an email with a link; once they accept, a manager lets them in. The roles it asks for
 * (`manages`: managing the family) go in this account's signed statement of it (the web's signedInvitation, 6.8): the id
 * is picked here, the statement signed by the core as a manager on the member list just synced, and sent with it. Whoever lets them in applies those roles in the admission, with no second question.
 */
fun FamilySync.invite(summary: GroupSummary, email: String, manages: Boolean) {
    val groupId = summary.id
    val address = email.trim()
    val roles = if (manages) listOf(GroupRole.MEMBERS) else emptyList()
    val invitationId = java.util.UUID.randomUUID().toString().lowercase()
    // Its expiry, once per send: now + 7 days in whole seconds, the second the server makes the row expire at (it refuses
    // a statement more than 5 minutes off its own now + 7 days).
    val expiresAt = (now().epochSecond + INVITATION_SECONDS).toULong()
    exclusive(groupId) {
        notMemberWipes(groupId) { inviteInTurn(summary, address, roles, invitationId, expiresAt) }
    }
}

/*
 * The statement signed and sent, in the family's turn: the family synced first, as every roster call is (stageCall), so it
 * is signed as a manager on the member list the server has now, under this account's key as that list names it (and the
 * ledger holds the account open: a phone that hasn't checked the family since it started has nothing committed).
 */
private fun FamilySync.inviteInTurn(summary: GroupSummary, email: String, roles: List<GroupRole>, invitationId: String, expiresAt: ULong) {
    val groupId = summary.id
    var listed = false
    // Another device may have replaced this account's keys while this phone was open.
    vault.servedIdentityKeys()
    // Room for new keys listed anew where another change got ahead of them.
    repeat(5) {
        when (val state = syncRevised(summary).state) {
            is FamilyState.Accepted -> {}
            // Let go of by the sync itself (published to the screens): said, nothing sent.
            FamilyState.Wiped -> throw FamilyFailure.notInFamily
            is FamilyState.Failed -> throw FamilyFailure(state.words)
            else -> throw FamilyFailure("Couldn’t check ${summary.name}. Try again.")
        }
        val answer = try {
            ledger.invitationSign(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), groupId, invitationId, email, roles, expiresAt)
        } catch (refused: CoreException) {
            // It counts under the keys their entry names alone, so new ones go on the list before it. Any other refusal is the answer.
            if (listed || refused.message != STALE_ENTRY) throw refused
            val due = api.managersDue(groupId)
            if (userId.lowercase() !in newKeysDue(groupId, due)) throw refused
            listed = listNewKeys(summary, newKeysCalls(groupId, due, setOf(userId.lowercase()))) != ListingStop.AGAIN
            // A family that couldn't be read is said by the sync that comes next.
            if (!lookForUnlinked(summary)) return@repeat
            heldUpBy(groupId, due).takeIf { it.isNotEmpty() }?.let { throw FamilyFailure(api.group(groupId).changedWords(it)) }
            return@repeat
        }
        when (val signed = answer) {
            is InvitationSigned.Signed -> { api.invite(groupId, email, roles, invitationId, signed.invitation); return }
            // Nothing committed after all (another device's change in between): synced once more.
            InvitationSigned.SyncFirst -> {}
        }
    }
    throw FamilyFailure("Couldn’t check ${summary.name}. Try again.")
}

/* How long an invitation is open: 7 days, as the server's own (route 11). */
internal const val INVITATION_SECONDS = 7L * 24 * 60 * 60

/* Rename the family (route 4), for a manager: the web's Rename family. */
fun FamilySync.renameFamily(groupId: String, name: String) = notMemberWipes(groupId) { api.rename(groupId, name.trim()) }

/* The invitations still open (route 12), and one cancelled (route 13). */
fun FamilySync.invitations(groupId: String): List<OpenInvitation> = notMemberWipes(groupId) { api.invitations(groupId) }
fun FamilySync.cancelInvitation(groupId: String, invitationId: String) = notMemberWipes(groupId) { api.revokeInvitation(groupId, invitationId) }

/* Who accepted and waits to be let in (route 16), and Not now on one of them (route 26). */
fun FamilySync.pending(groupId: String): List<PendingPerson> = notMemberWipes(groupId) { api.pending(groupId) }
fun FamilySync.turnDown(groupId: String, userId: String) = notMemberWipes(groupId) { turnDownInTurn(groupId, userId) }

private fun FamilySync.turnDownInTurn(groupId: String, userId: String) = exclusive(groupId) {
    // A Let them in for them kept here must never admit them after they're turned down (if they accept a new invitation),
    // so every kept admission of theirs goes first, in the family's turn, and only then is the decline sent: a decline
    // whose answer is lost, or a cleanup that can't finish (a delete that doesn't hold throws), never leaves one to replay.
    for (kept in outbox.list(this.userId, groupId)) {
        val read = try { ledger.outboxOpen(groupId, kept.outboxId, this.userId, kept.entry) } catch (_: CoreException.Sealed) { continue }
        val admits = read.route() as? ChainRoute.Admit ?: continue
        if (admits.userId.equals(userId, ignoreCase = true)) outbox.delete(this.userId, groupId, kept.outboxId)
    }
    api.decline(groupId, userId)
}
