package com.hushos.app.data.families

import com.hushos.core.ChainRoute
import org.json.JSONObject

/*
 * What a kept call came to, when it has words for the person: a refusal (all that's left of its call), or a call another
 * manager's change overtook, so nothing of it was made and the person makes it again, or how a removal ended.
 * Kept on disk while still to be said (FamilyOutbox.keepEnd); the live outbox resume says it the same way (FamiliesModel.sayEnd). iOS's
 * FamilyRecords.UnsaidEnd.
 */
data class KeptEnd(val outboxId: String, val kind: String, val words: String? = null, val userId: String? = null) {
    /* Its notice, or none for a kind this build doesn't know. `name` gives a person's first name. */
    fun notice(family: String, name: (String) -> String?): String? = when (kind) {
        REFUSED, SAID -> words
        ADMIT -> "${userId?.let(name) ?: "Someone waiting to join"} wasn’t let in earlier. Let them in again."
        // A role change, removal or folder deletion: nothing of it was made. (Due work, marking someone left or a folder's
        // new keys, is worked out again from route 3 and needs no word.)
        CHANGED -> "$family changed while you were working on it. Try again."
        AREAS -> "The folder wasn’t made because $family changed. Make it again."
        else -> null
    }

    /* The end it was kept from, as `sendKept` finishes an entry with it: a refusal, or a call another change overtook. */
    fun end(): CallEnd = when (kind) {
        REFUSED -> CallEnd.Refused(words.orEmpty())
        SAID -> CallEnd.Landed
        else -> CallEnd.Stale
    }

    fun json(): JSONObject = JSONObject().put("outboxId", outboxId).put("kind", kind).also { json ->
        words?.let { json.put("words", it) }
        userId?.let { json.put("userId", it) }
    }

    companion object {
        const val REFUSED = "refused"
        /* A removal's end, in the words to say: it went through later (sendKept), or was let go of (letGoOfRemovals). */
        const val SAID = "said"
        const val ADMIT = "admit"
        const val CHANGED = "changed"
        const val AREAS = "areas"

        /* The end worth saying, or none (one that landed, is pending, or was due work). */
        fun of(outboxId: String, route: ChainRoute?, end: CallEnd): KeptEnd? {
            val id = outboxId.lowercase()
            return when {
                end is CallEnd.Refused -> KeptEnd(id, REFUSED, words = end.words)
                end != CallEnd.Stale -> null
                route is ChainRoute.Admit -> KeptEnd(id, ADMIT, userId = route.userId.lowercase())
                route is ChainRoute.Member || route is ChainRoute.Remove || route is ChainRoute.Delete -> KeptEnd(id, CHANGED)
                route is ChainRoute.Areas -> KeptEnd(id, AREAS)
                else -> null
            }
        }

        /* One read back from disk, or none for one that can't be read. */
        fun from(json: JSONObject): KeptEnd? {
            val outboxId = json.optString("outboxId").takeIf { it.isNotEmpty() } ?: return null
            val kind = json.optString("kind").takeIf { it.isNotEmpty() } ?: return null
            return KeptEnd(outboxId, kind, json.optString("words").takeIf { json.has("words") }, json.optString("userId").takeIf { json.has("userId") })
        }
    }
}
