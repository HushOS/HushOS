package com.hushos.app.data.drive

import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.families.GroupsApiError
import com.hushos.core.WaitingTold
import org.json.JSONArray
import org.json.JSONObject

/* The most links one deletion can name: over it the server refuses the list, so the button stays off. */
const val MAX_WAITING_LINKS = 500

/*
 * What somebody was told waits in what they delete, link by link, as every request of that deletion sends it. An empty list says
 * nothing was said to wait. `until` stays the server's own text, to the microsecond: made into a date and back, it is refused.
 */
fun List<WaitingTold>.asJson(): JSONArray = JSONArray(map { JSONObject().put("linkId", it.linkId).put("files", it.files.toInt()).put("until", it.until) })

val List<WaitingTold>.fileCount: Int get() = sumOf { it.files.toInt() }

/*
 * How many files wait for one link, for what is said before something goes that takes them with it. `path`: its folder and
 * those above it, and `trashed` as many of them as are in the Trash.
 */
data class WaitingCount(val linkId: String, val workspaceId: String, val nodeId: String, val path: List<String>, val trashed: List<String>, val files: Int, val until: String) {
    /* Whether its link is on this folder or one inside it. */
    fun isIn(folder: NodeView): Boolean = workspaceId == folder.workspaceId.lowercase() && folder.id.lowercase() in path
    /* Whether deleting one of these from the Trash takes it. */
    fun goesWith(ids: Set<String>): Boolean = trashed.any { it in ids }

    val told: WaitingTold get() = WaitingTold(linkId, files.toUInt(), until)

    companion object {
        fun from(json: JSONObject): WaitingCount {
            fun ids(name: String) = json.getJSONArray(name).let { all -> (0 until all.length()).map { all.getString(it).lowercase() } }
            return WaitingCount(json.getString("linkId"), json.getString("workspaceId").lowercase(), json.getString("nodeId").lowercase(), ids("path"), ids("trashed"), json.getInt("files"), json.getString("until"))
        }
    }
}

/*
 * The server's refusal `files-waiting` (409): more files came in through links than was told, so nothing of that request happened.
 * `waiting`: what waits in it now. `planStopped`: a leave or an account's deletion had stopped its plan by then, as `says` tells.
 * It is never answered by sending again: whoever asked is asked once more, with the new number.
 */
class FilesWaiting(val waiting: List<WaitingTold>, val planStopped: Boolean = false, val says: String? = null) {
    companion object {
        const val CODE = "files-waiting"

        /* Null for any other failure, and for one that doesn't say what waits: that one is a refusal like the rest. */
        fun of(error: Throwable?): FilesWaiting? = when (error) {
            is ApiError -> of(error.code, error.data, error.message)
            is GroupsApiError -> of(error.code, error.data, error.message)
            is AuthFailure -> of(error.code, error.data, error.message)
            else -> null
        }

        fun of(code: String?, data: JSONObject?, says: String?): FilesWaiting? {
            if (code != CODE) return null
            val links = data?.optJSONArray("waiting") ?: return null
            val told = (0 until links.length()).map { at ->
                val link = links.optJSONObject(at) ?: return null
                val files = (link.opt("files") as? Int)?.takeIf { it >= 0 } ?: return null
                WaitingTold(link.opt("linkId") as? String ?: return null, files.toUInt(), link.opt("until") as? String ?: return null)
            }
            return FilesWaiting(told, data.optBoolean("planStopped"), says)
        }

        /* Those of several requests as one: each link once, as said last. */
        fun together(refusals: List<FilesWaiting>): FilesWaiting =
            FilesWaiting(refusals.flatMap { it.waiting }.associateBy { it.linkId }.values.toList())
    }
}
