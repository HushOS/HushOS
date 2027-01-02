package com.hushos.app.data.drive

import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.formatSpace
import org.json.JSONObject
import java.text.NumberFormat
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/*
 * How long a drive keeps its files' earlier versions (docs/version-history-design.md 1): what is said of it, and the question before
 * some go. In the web's words (lib/drive/version-words.ts) and the iPhone's; all are held to e2e/fixtures/versions/cases.json.
 */

/* From the shortest. */
enum class VersionKeep(val says: String) {
    MONTH("30 days"), YEAR("1 year"), DECADE("10 years");

    companion object {
        fun of(text: String): VersionKeep = entries.firstOrNull { it.says == text } ?: throw org.json.JSONException("No such time: $text")
    }
}

/* Somebody's own files, or all of a family's folders. */
data class VersionTime(
    /* What was chosen, or a year where nobody has. It stays when a plan ends and counts again with the next. */
    val chosen: VersionKeep,
    /* What counts; null where the family's plan can't be read just now. */
    val now: VersionKeep?,
    /* When `chosen` begins to count, a day after a shorter one was chosen. */
    val changesAt: Instant? = null,
    /* With the plan gone: when those older than 30 days begin to go. */
    val goesAt: Instant? = null,
    val mayChoose: Boolean = false,
) {
    /* What is kept now. One chosen a moment ago doesn't count yet. */
    val counts: VersionKeep get() = now ?: chosen

    /* Null where it can't be told. */
    fun words(at: Instant = Instant.now()): String? {
        if (now == null) return null
        fun rule(keep: VersionKeep) = "ersions are kept for 30 days${if (keep == VersionKeep.MONTH) "" else ", then one a month for ${keep.says}"}, while there’s room."
        goesAt?.let { return "From ${AddLinkWords.day(it, at)}, v${rule(VersionKeep.MONTH)}" }
        changesAt?.let { return "From ${AddLinkWords.day(it, at)}, v${rule(chosen)}" }
        return "V${rule(now)}"
    }

    companion object {
        fun from(json: JSONObject): VersionTime = reading {
            VersionTime(VersionKeep.of(json.getString("chosen")), json.nullableString("now")?.let(VersionKeep::of), json.moment("changesAt"), json.moment("goesAt"), json.getBoolean("mayChoose"))
        }

        private fun JSONObject.moment(name: String): Instant? = nullableString(name)?.let {
            try { Instant.parse(it) } catch (unread: java.time.format.DateTimeParseException) { throw org.json.JSONException(unread.toString()) }
        }
    }
}

/*
 * One time picked for one drive, by one answer of the server's: whether it deletes any, and so is asked about first, and the time it
 * is held to. The only thing a save takes; nothing on its way reads the setting again.
 */
class VersionChoice private constructor(val workspaceId: String, val keep: VersionKeep, /* What was chosen as it was picked. */ val shown: VersionKeep, val deletes: Boolean) {

    /* The question before it is saved; without a figure where there was none in time. */
    fun question(goes: VersionsGone?): String {
        val what = goes?.let { "${NumberFormat.getIntegerInstance(Locale.US).format(it.versions)} ${if (it.versions == 1) "version" else "versions"}" } ?: "Versions"
        val size = goes?.bytes?.takeIf { it > 0 }?.let { ", ${formatSpace(it)}," }.orEmpty()
        return "$what older than ${keep.says}$size ${if (goes?.versions == 1) "goes" else "go"} from tomorrow. This can’t be undone."
    }

    companion object {
        /* Null where there is nothing to save: it is chosen, or isn't this person's to choose. */
        fun of(workspaceId: String, keep: VersionKeep, time: VersionTime): VersionChoice? =
            if (time.mayChoose && time.chosen != keep) VersionChoice(workspaceId, keep, time.chosen, deletes = keep < time.counts) else null
    }
}

/* What a shorter time deletes once it counts. */
data class VersionsGone(val versions: Int, val bytes: Long)

/* Until when a version stays, by its age: a file's limits or a full drive can take it sooner. `atLeast`: it may stay longer. */
data class VersionStays(val until: Instant, val atLeast: Boolean) {
    /* For its details. */
    fun words(now: Instant = Instant.now()): String = "Until ${AddLinkWords.day(until, now)}${if (atLeast) " or longer" else ""}, while there’s room"

    /* On its row only in its last week, and only where that is the day. */
    fun goes(now: Instant = Instant.now()): String? =
        if (atLeast || Duration.between(now, until) >= Duration.ofDays(7)) null
        else "Goes ${DateTimeFormatter.ofPattern("d MMM", Locale.UK).format(until.atZone(ZoneId.systemDefault())).replace("Sept", "Sep")}"

    companion object {
        /* Null where the server doesn't say. */
        fun from(json: JSONObject?): VersionStays? = json?.let { said -> runCatching { VersionStays(Instant.parse(said.getString("until")), said.getBoolean("atLeast")) }.getOrNull() }
    }
}

/*
 * How long each drive keeps them, as it was read last. Each question and each change has a number, counted up, and only the last one's
 * answer counts. While a change is out nothing is asked: an answer from before it would be drawn over what was chosen.
 */
data class VersionTimes(private val reads: Map<String, Read> = emptyMap()) {
    /* `failed`: the last question had no answer. What was read before stays, and is shown. */
    data class Read(val time: VersionTime? = null, val failed: Boolean = false, internal val last: Int = 0, internal val changing: Boolean = false) {
        /* Whether there is anything to say of it: a time, a choice, or that it couldn't be had. */
        val shows: Boolean get() = failed || time != null && (time.now != null || time.mayChoose)
    }

    operator fun get(workspaceId: String): Read? = reads[workspaceId.lowercase()]

    fun asked(workspaceId: String, ask: Int): VersionTimes = of(workspaceId).let { if (it.changing) this else with(workspaceId, it.copy(last = ask)) }
    fun changing(workspaceId: String, ask: Int): VersionTimes = with(workspaceId, of(workspaceId).copy(last = ask, changing = true))

    /* Whether `ask` is the one whose answer counts. */
    fun decides(workspaceId: String, ask: Int): Boolean = this[workspaceId]?.last == ask

    /* `time` is null without an answer. */
    fun answered(workspaceId: String, ask: Int, time: VersionTime?): VersionTimes =
        if (!decides(workspaceId, ask)) this else with(workspaceId, if (time != null) Read(time, last = ask) else of(workspaceId).copy(failed = true, changing = false))

    /* A change that wasn't made, or that nobody knows of: what was read stays until it is asked again. */
    fun unchanged(workspaceId: String, ask: Int): VersionTimes = if (!decides(workspaceId, ask)) this else with(workspaceId, of(workspaceId).copy(changing = false))

    /* Not this account's to see any more, as the server answered `ask`. */
    fun gone(workspaceId: String, ask: Int): VersionTimes = if (decides(workspaceId, ask)) without(listOf(workspaceId)) else this
    fun without(workspaces: Collection<String>): VersionTimes = workspaces.mapTo(HashSet()) { it.lowercase() }.let { gone -> VersionTimes(reads - gone) }

    private fun of(workspaceId: String) = this[workspaceId] ?: Read()
    private fun with(workspaceId: String, read: Read) = VersionTimes(reads + (workspaceId.lowercase() to read))
}

internal fun DriveApi.versionTime(workspaceId: String): VersionTime = VersionTime.from(get("/workspaces/$workspaceId/version-time"))

/* Null where the server has no figure in time. */
internal fun DriveApi.versionsGone(workspaceId: String, keep: VersionKeep): VersionsGone? =
    get("/workspaces/$workspaceId/version-time/shorter" + q("keep" to keep.says)).let { answer ->
        reading { if (answer.isNull("goes")) null else answer.getJSONObject("goes").let { VersionsGone(it.getInt("versions"), it.getString("bytes").toLongOrNull() ?: 0L) } }
    }

/* Held to what was chosen as it was picked: where that is another time by now nothing is changed (409, `stale`). */
internal fun DriveApi.keepVersions(choice: VersionChoice, onSend: () -> Unit): VersionTime =
    VersionTime.from(write(choice.workspaceId, "/workspaces/${choice.workspaceId}/version-time", JSONObject().put("keep", choice.keep.says).put("shown", choice.shown.says), "PUT", onSend))

/* Whether the server keeps more than one, which decides whether any of this is shown. Throws where it hasn't said. */
fun Vault.keepsVersions(): Boolean = try { api.get("/capabilities").optBoolean("keepVersions") } catch (none: NotFound) { if (noAnswer(none)) throw none else false } catch (error: ApiError) { if (error.status == 501) false else throw error }

/*
 * Saved once, and only where this device may write, as every delete: a shorter one takes versions away. `allowed` is asked again as
 * the request goes. Without an answer it may have been saved: the setting is read and says so, and nothing is sent again.
 */
fun Vault.keepVersions(choice: VersionChoice, allowed: () -> Boolean): VersionTime = try {
    deletingForGood(choice.workspaceId, allowed) { _, last -> api.keepVersions(choice, last) }
} catch (lost: Exception) {
    if (!noAnswer(lost) && lost !is UnreadAnswer || !allowed()) throw lost
    val now = try { api.versionTime(choice.workspaceId) } catch (_: Exception) { throw lost }
    if (now.chosen == choice.keep) now else throw lost
}
