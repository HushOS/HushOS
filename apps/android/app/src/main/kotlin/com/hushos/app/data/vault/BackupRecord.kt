package com.hushos.app.data.vault

import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.trust.opensStill
import com.hushos.core.BackupAsked
import com.hushos.core.BackupMark
import com.hushos.core.BackupPlace
import com.hushos.core.BackupState
import com.hushos.core.BackupStop
import com.hushos.core.BackupViewer
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

/*
 * Who can open the folder photos go into, and what a phone asks about it (docs/photos-design.md 3.3). What is in the sealed
 * record, and what of it counts, is decided in the core (`drive/backup_record.rs`); reading and writing it is Backup.kt.
 *
 * The rule under all of it: no answer is never "nobody", and never a yes.
 */

/* Where a phone backs up to (`place`), and the folder in it the next photos go into (a year's, or the place itself). */
data class BackupSpot(val place: BackupPlace, val into: String = place.folder)

/*
 * Someone who can open a folder, or may be able to: the server's list and this phone's own, together. `who`: as the server's
 * audience spells them (`person:<account>`, `link:<link>`, `family:<group>`). `shares`: a person's live ones, as the server
 * names them. `email`: by the server's word; of somebody only this phone's list has, the one the account keeps of its contact. No
 * name goes with it, a contact's neither: that is what they call themselves, and it may be another's address. `served`: the
 * server lets them in as well, so an upload has to name them.
 */
data class BackupOpener(
    val who: String, val shares: List<String> = emptyList(), val email: String? = null, val served: Boolean = false,
    /* One of this account's devices let them in: its own sealed list has them. */
    val noted: Boolean = false,
) {
    internal val viewer get() = BackupViewer(who, shares)

    /*
     * On this phone's list and not on the server's: they left the share themselves, or the server keeps quiet about them.
     * There is no share for the record's yes to name, so what is answered about them stays on this phone.
     */
    internal val unlisted get() = !served && who.startsWith("person:")
}

/*
 * What a phone asks before photos go on: every folder of its own that needs an answer, in one question. `asked`: what was in the
 * record when it was shown; a take-back since, or another record, and no answer to it stands. `first`: this phone has just met
 * the record, so the answer is for all of its folders that others can open.
 */
data class BackupQuestion(val folders: List<Folder>, internal val asked: BackupAsked, internal val first: Boolean) {
    data class Folder(val place: BackupPlace, val who: List<BackupOpener>)
}

sealed interface BackupDecision {
    /* Photos may go up, and the upload names `audience`. */
    data class Go(val audience: List<String>) : BackupDecision
    /* Somebody can open the folder whom nobody said yes to. */
    data object Ask : BackupDecision
    /* The record can't be gone by. AGAIN: its first bad answer, which a later look settles. */
    data class Wait(val state: BackupState) : BackupDecision
    /* Someone of a kind this app doesn't know can open the folder. */
    data object WaitUnknown : BackupDecision
}

/*
 * `question`: what to ask, for every Ask at once. `restartedBy`: another device started the record again, said once: its name,
 * empty where the record has none. `chosen`: the folders this phone backs up to, as the same look saw them (`Backup.places`).
 */
class BackupCheck(val decisions: Map<BackupSpot, BackupDecision>, val question: BackupQuestion?, val restartedBy: String?, val chosen: List<BackupPlace>)

sealed interface BackupSaved {
    data object Saved : BackupSaved
    /* Something was taken back since the question was shown, or the record is another one: look again. */
    data object AskAgain : BackupSaved
    data class Wait(val state: BackupState) : BackupSaved
    /* It would pass the record's limit, so nothing was changed. */
    data object Full : BackupSaved
    /* A choice whose answer came after backup was turned off: it stays off (`BackupDesk.choose`). */
    data object Off : BackupSaved

    /* No later try helps: the record can't be used, and only a new one can (`Backup.startAgain`). */
    val wantsNewRecord get() = this is Wait && (state == BackupState.BROKEN || state == BackupState.OLDER)
}

/* This phone can't say who can open a folder. Never taken for "nobody". */
class BackupUntold : Exception("HushOS couldn’t check who can open this folder.")

/* The server itself says that the backup folder isn't there (`FOLDER_GONE`), or that it is in the Trash. */
class BackupFolderAway(val place: BackupPlace, val why: BackupStop, said: Exception) : Exception(said.message, said)

/*
 * A folder's sharing as it is now. `path`: the folder asked about first, the drive's top folder last. `known`: what this
 * phone's own copy of the tree has above it besides, since a server that leaves a folder out doesn't hide its shares.
 * `family`: the family whose folder it is.
 */
internal class FolderSharing(
    private val path: List<String>, private val known: List<String>, private val shares: Map<String, List<OwnedShare>>,
    private val links: Map<String, List<LinkView>>, private val noted: List<Noted>, private val family: String?,
    /* The addresses of the account's contacts, by their ids. */
    private val contacts: Map<String, String> = emptyMap(),
) {
    /* Somebody this phone's own sealed list has an item shared with: an account's id, or `link:<id>`. */
    data class Noted(val nodeId: String, val grantee: String)

    /*
     * Everyone who can open what lands in `folder`, one of those on the path: by the shares and links on it and above it,
     * never by one on a folder below it. `byServer`: whether a link is past its end goes by what the server said of it, not by
     * this phone's clock, where the answer is held against the server's own.
     */
    fun openers(folder: String, now: Instant = Instant.now(), byServer: Boolean = false): List<BackupOpener> {
        val at = path.indexOf(folder.lowercase())
        if (at < 0) throw BackupUntold()
        val over = path.drop(at) + (known - path.toSet())
        val found = LinkedHashMap<String, BackupOpener>()
        fun add(who: String, change: (BackupOpener) -> BackupOpener = { it }) { found[who] = change(found[who] ?: BackupOpener(who)) }
        family?.let { group -> add("family:${group.lowercase()}") { it.copy(served = true) } }
        for (id in over) {
            for (share in shares[id].orEmpty()) add("person:${share.granteeId.lowercase()}") {
                it.copy(shares = it.shares + share.id.lowercase(), email = share.granteeEmail, served = true)
            }
            // The server lists one past its end too, and lets nobody in by it.
            for (link in links[id].orEmpty()) add("link:${link.id.lowercase()}") { it.copy(served = it.served || !link.ended && (byServer || opensStill(link, now))) }
        }
        for (entry in noted) if (entry.nodeId.lowercase() in over) {
            val grantee = entry.grantee.lowercase()
            add(if (grantee.startsWith("link:")) grantee else "person:$grantee") { it.copy(noted = true) }
        }
        return found.values.map { if (it.who.startsWith("person:")) it.copy(email = it.email ?: contacts[it.who.removePrefix("person:")]) else it }
    }

    companion object {
        /*
         * The folders from `folder` up, by the server's answer. Thrown where that is of another folder, or doesn't lead to
         * the top: what was left out may be the shared one.
         */
        fun path(folder: String, page: List<NodeView>): List<String> {
            val path = page.reversed()
            val whole = path.firstOrNull()?.id.equals(folder, ignoreCase = true) &&
                path.withIndex().all { (at, node) -> node.parentId.equals(path.getOrNull(at + 1)?.id, ignoreCase = true) }
            if (!whole) throw BackupUntold()
            return path.map { it.id.lowercase() }
        }
    }
}

/*
 * What this phone keeps of the record between looks: numbers and random ids, and this phone's own name. With the account's
 * other documents in the mirror, so a sign-out deletes it, and nothing is kept after one. `name` and `to`: this phone's own
 * entry as last seen, to be put back into a record that was started again.
 */
internal data class BackupKept(
    val mark: BackupMark? = null, val name: String? = null, val to: List<BackupPlace> = emptyList(), val answered: List<Answered> = emptyList(),
) {
    /* A yes to somebody the record can't hold one for (`BackupOpener.unlisted`), as good as the record was when it was given. */
    data class Answered(val place: BackupPlace, val who: String, val record: String?, val undone: ULong)

    fun hasAnswer(opener: BackupOpener, place: BackupPlace, asked: BackupAsked) =
        asked.record != null && opener.unlisted && Answered(place, opener.who, asked.record, asked.undone) in answered

    fun json(): String = JSONObject()
        .put("mark", mark?.let {
            JSONObject().put("version", it.version.toLong()).put("id", it.id ?: JSONObject.NULL).put("agreed", it.agreed).put("past", JSONArray(it.past))
                .put("unread", it.unread?.toLong() ?: JSONObject.NULL)
        } ?: JSONObject.NULL)
        .put("name", name ?: JSONObject.NULL).put("to", JSONArray(to.map(::placeJson)))
        .put("answered", JSONArray(answered.map {
            placeJson(it.place).put("who", it.who).put("record", it.record ?: JSONObject.NULL).put("undone", it.undone.toLong())
        })).toString()

    companion object {
        /*
         * Whether `next` may take the mark's place: another look may have moved it on since the one that made `next`. Of one
         * record the later version is the newer; of two, the one that replaced the other.
         */
        fun follows(kept: BackupMark?, next: BackupMark): Boolean {
            val id = kept?.id ?: return true
            return if (next.id == id) next.version >= kept.version else id in next.past
        }

        private fun placeJson(place: BackupPlace) = JSONObject().put("space", place.space).put("folder", place.folder)
        private fun place(json: JSONObject) = BackupPlace(json.getString("space"), json.getString("folder"))
        private fun JSONObject.text(key: String) = if (isNull(key)) null else getString(key)
        private fun <T> JSONArray.each(make: (JSONObject) -> T) = (0 until length()).map { make(getJSONObject(it)) }

        fun of(text: String): BackupKept = JSONObject(text).let { json ->
            BackupKept(
                mark = if (json.isNull("mark")) null else json.getJSONObject("mark").let { mark ->
                    val past = mark.getJSONArray("past")
                    BackupMark(mark.getLong("version").toULong(), mark.text("id"), mark.getBoolean("agreed"), (0 until past.length()).map(past::getString),
                        if (mark.isNull("unread")) null else mark.getLong("unread").toULong())
                },
                name = json.text("name"), to = json.getJSONArray("to").each(::place),
                answered = json.getJSONArray("answered").each { Answered(place(it), it.getString("who"), it.text("record"), it.getLong("undone").toULong()) },
            )
        }
    }
}
