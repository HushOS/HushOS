package com.hushos.app.data.photos

import com.hushos.core.BackupHold
import com.hushos.core.BackupStop
import com.hushos.core.PhotoLoss
import org.json.JSONObject

/* How the last run to a folder ended, those a screen says more of first. Kept by its name. */
enum class BackupEnd { ASKS, UNSURE, UNCHECKED, TRASH, GONE, PAUSED, SET_ASIDE, APP, SERVER, FULL, PHOTOS_CLOSED, OFFLINE, COSTLY, BATTERY, LATER, THROUGH }

/* What a screen says of backup as a whole. The folder's name, and who can open it, it asks elsewhere. */
sealed interface BackupSays {
    /* `last`: when the last photo landed, null where this phone found all of them there. */
    data class Done(val photos: Int, val last: Long?) : BackupSays
    data class Going(val done: Int, val photos: Int) : BackupSays
    /* Nothing is left to send, and some older photos still have to be compared. */
    data class Checking(val done: Int, val photos: Int) : BackupSays
    data class Held(val hold: BackupHold, val photos: Int, val size: Long) : BackupSays
    data class Full(val photos: Int) : BackupSays
    /* All that came since is there, and the person has to say whether these older ones are to go up. */
    data class Older(val photos: Int) : BackupSays
    /* It got to every photo, and some aren't in HushOS. */
    data class Partly(val done: Int, val photos: Int) : BackupSays
    /* Nothing goes on before something is done about it. */
    data class Stuck(val why: BackupEnd) : BackupSays
}

/*
 * What the runs to one folder found, for its screens (docs/photos-design.md 3.6). It is kept after every step, so that it can be
 * said while none goes on, and after the app was closed. Only numbers: no name and no photo. `size`: of those that wait.
 * `end`: null while a run goes on, and of one that was cut off. `lost`: of those that were there, how many the phone still has and
 * HushOS no longer as they were sent, as far as it is sure that they are the very bytes, those the person deleted for good among them, and `unsound` those no run found missing yet. `whole`: every photo was looked at;
 * before that the others only stand where the phone's list has them, and nothing is called backed up. `videos`: how many of the
 * too large ones, and of those the phone has no room for, are videos.
 */
data class BackupSeen(val counts: Map<BackupStands, Int>, val size: Long, val last: Long?, val end: BackupEnd?, val lost: Map<PhotoLoss, Int> = emptyMap(),
                      val unsound: Int = lost.values.sum(), val whole: Boolean = true, val videos: Map<BackupStands, Int> = emptyMap()) {
    val photos get() = counts.values.sum()
    fun of(where: BackupStands) = counts[where] ?: 0
    /* Sent as soon as it can be. Every other one that isn't there has a reason of its own. */
    private val waiting get() = of(BackupStands.WAITS) + of(BackupStands.COMPARES)
    /* A run got to its end, and what it found stands until another finds something else. */
    internal val settled get() = end == BackupEnd.THROUGH && whole
    internal fun nothingNew(since: BackupSeen) = waiting == 0 && lost == since.lost && unsound == since.unsound && videos == since.videos && counts - BackupStands.IN_HUSHOS == since.counts - BackupStands.IN_HUSHOS

    /* `allLost`: with those the phone has no more (`PhotoList.lost`). */
    fun says(allLost: Int = 0): BackupSays {
        val done = of(BackupStands.IN_HUSHOS) - unsound
        fun going() = if (of(BackupStands.WAITS) == 0 && of(BackupStands.COMPARES) > 0) BackupSays.Checking(done + of(BackupStands.OLDER), photos) else BackupSays.Going(done, photos)
        fun over() = when {
            of(BackupStands.OLDER) > 0 -> BackupSays.Older(of(BackupStands.OLDER))
            allLost > 0 -> BackupSays.Partly(done, photos)
            done == photos -> if (whole) BackupSays.Done(photos, last) else BackupSays.Going(done, photos)
            // Nothing else is left, and a file that broke off each time is only read again at night.
            done + of(BackupStands.COMPARES) == photos -> BackupSays.Checking(done, photos)
            else -> BackupSays.Partly(done, photos)
        }
        fun held(hold: BackupHold) = if (waiting == 0 && whole) over() else BackupSays.Held(hold, waiting, size)
        return when (end) {
            // It goes on by itself in a moment.
            null, BackupEnd.LATER -> if (waiting == 0) over() else going()
            BackupEnd.THROUGH -> over()
            BackupEnd.OFFLINE -> held(BackupHold.OFFLINE)
            BackupEnd.COSTLY -> held(BackupHold.COSTLY)
            BackupEnd.BATTERY -> held(BackupHold.BATTERY)
            // Those that are only compared may be there, and need no room.
            BackupEnd.FULL -> of(BackupStands.WAITS).let { if (it == 0) over() else BackupSays.Full(it) }
            else -> BackupSays.Stuck(end)
        }
    }

    /* There are more by now than were looked at. */
    internal fun unfinished() = copy(whole = false, end = end.takeIf { it != BackupEnd.THROUGH })

    private operator fun plus(other: BackupSeen) = BackupSeen(
        BackupStands.entries.associateWith { of(it) + other.of(it) }.filterValues { it > 0 }, size + other.size,
        listOfNotNull(last, other.last).maxOrNull(), null,
        (lost.keys + other.lost.keys).associateWith { (lost[it] ?: 0) + (other.lost[it] ?: 0) }, unsound + other.unsound, whole && other.whole,
        (videos.keys + other.videos.keys).associateWith { (videos[it] ?: 0) + (other.videos[it] ?: 0) },
    )

    fun record(): String = JSONObject().put("counts", JSONObject(counts.mapKeys { it.key.name })).put("size", size).put("last", last).put("end", end?.name)
        .put("lost", JSONObject(lost.mapKeys { it.key.name })).put("unsound", unsound).put("whole", whole)
        .put("videos", JSONObject(videos.mapKeys { it.key.name })).toString()

    companion object {
        /* No run has looked there yet. */
        val UNSEEN = BackupSeen(emptyMap(), 0, null, null, whole = false)

        /* Several picked folders that go to the same one: what holds up any of them is said, also while no run has got to another yet. */
        fun together(all: List<BackupSeen>): BackupSeen {
            val ends = all.filter { it != UNSEEN }.map { it.end }
            // What needs the person, or its folder back, comes before what goes on by itself.
            val stuck = ends.filterNotNull().filter { it != BackupEnd.THROUGH && it !in BackupWatch.GOES_ON }.minOrNull()
            return all.reduce(BackupSeen::plus).copy(end = if (stuck != null) stuck else if (null in ends) null else ends.filterNotNull().minOrNull()?.takeIf { it != BackupEnd.THROUGH || ends.size == all.size })
        }

        /* Null for one a later version wrote: the next run says it anew. */
        fun from(record: String): BackupSeen? = runCatching {
            val its = JSONObject(record)
            fun numbers(name: String) = its.getJSONObject(name).let { all -> all.keys().asSequence().associateWith(all::getInt) }
            fun stands(name: String) = numbers(name).mapKeys { BackupStands.valueOf(it.key) }
            BackupSeen(stands("counts"), its.getLong("size"), if (its.has("last")) its.getLong("last") else null, if (its.has("end")) BackupEnd.valueOf(its.getString("end")) else null,
                numbers("lost").mapKeys { PhotoLoss.valueOf(it.key) }, its.getInt("unsound"), its.getBoolean("whole"), stands("videos"))
        }.getOrNull()

        /* Null where nothing is backed up to that folder any more. */
        fun end(ends: BackupEnds): BackupEnd? = when (ends) {
            BackupEnds.Through -> BackupEnd.THROUGH
            is BackupEnds.Held -> when (ends.hold) { BackupHold.OFFLINE -> BackupEnd.OFFLINE; BackupHold.COSTLY -> BackupEnd.COSTLY; BackupHold.BATTERY -> BackupEnd.BATTERY }
            is BackupEnds.Asks -> BackupEnd.ASKS
            is BackupEnds.Unsure -> BackupEnd.UNSURE
            BackupEnds.NotChosen -> null
            BackupEnds.Unchecked -> BackupEnd.UNCHECKED
            BackupEnds.PhotosClosed -> BackupEnd.PHOTOS_CLOSED
            is BackupEnds.Stopped -> when (ends.why) {
                BackupStop.TRASH -> BackupEnd.TRASH
                BackupStop.FOLDER_GONE -> BackupEnd.GONE
                BackupStop.PAUSED -> BackupEnd.PAUSED
                BackupStop.SET_ASIDE -> BackupEnd.SET_ASIDE
                BackupStop.FULL -> BackupEnd.FULL
                BackupStop.APP -> BackupEnd.APP
                BackupStop.SERVER -> BackupEnd.SERVER
                else -> BackupEnd.LATER
            }
        }
    }
}

/* The large videos that are partly there, which may take days. `sent`: of their `size`. */
data class BackupLarge(val videos: Int, val sent: Long, val size: Long)

/*
 * All a screen needs to say how backup to one folder stands, and to ask about what waits for the person's yes. `asked`: what
 * "Back up anyway" is for now (`PhotoList.anyway`).
 */
data class BackupFound(val seen: BackupSeen, val asked: List<AskedPhoto>, val lost: Map<PhotoLoss, Int>, val large: BackupLarge?) {
    /* A file may be left out for now while its app fetches it anew. With a part of it on its way, or a question about it, not all is there. */
    fun says() = seen.says(lost.values.sum()).let {
        if (it !is BackupSays.Done) it else if (large != null) BackupSays.Going(it.photos, it.photos) else if (asked.isNotEmpty()) BackupSays.Partly(it.photos, it.photos + asked.size) else it
    }
}

/*
 * Follows one run (`BackupRun.run`: `listed` with the photos of each round, then `told`, then `ended`) and keeps what it found.
 * A photo the run hasn't looked at yet stands where the phone's list has it, or every hour the screen would begin at nothing. As
 * long as it finds nothing new, what the last whole run found stays: that one looked at every photo. `mark`, `unlisted`: the library's own.
 */
internal class BackupWatch(private val list: PhotoList, private val place: PhotoTarget, private val source: String, private val mark: (PickedPhoto) -> String?, private val unlisted: () -> List<PhotoRef> = { emptyList() }) {
    constructor(list: PhotoList, place: PhotoTarget, from: PhotoLibrary) : this(list, place, from.source, from::markOf, from::unlisted)
    /* `looked`: by this run. */
    private class Its(val stands: BackupStands, val size: Long, val looked: Boolean, val video: Boolean)
    private val all = HashMap<PhotoRef, Its>()
    private val counts = HashMap<BackupStands, Int>()
    private val videos = HashMap<BackupStands, Int>()
    private var size = 0L
    private var unlooked = 0
    private var listed = false
    /* Not listed for now (`PhotoList.apart`), for their app fetches them anew: the question about them, or the yes, stands. */
    private var apart = emptyMap<PhotoRef, BackupStands>()
    /* As the library lists them. Not one a look of this run found another answer for: it may have been edited just now. */
    private val listing = HashMap<PhotoRef, PickedPhoto>()
    private var kept = list.seen(place, source)
    private var anew = list.anew()

    /* Before the choice is read that they are listed by. */
    fun lists() { anew = list.anew() }
    fun listed(photos: List<PickedPhoto>) {
        val stood = list.stood(place)
        val here = photos.mapTo(HashSet()) { it.photo }
        // Not those that are only not to be backed up, as videos once they are off: nothing ever becomes of them.
        apart = list.apart(place, source, unlisted().filterTo(HashSet()) { it !in here })
        all.keys.filter { it !in here }.forEach { put(it, null) }
        for ((photo, stands) in apart) put(photo, Its(stands, 0, looked = true, video = false))
        for (one in photos) all[one.photo].let { was -> put(one.photo, Its(was?.stands ?: stood[one.photo] ?: BackupStands.WAITS, one.size ?: 0, was?.looked == true, one.isVideo)) }
        listed = true
        listing.clear()
        photos.associateByTo(listing) { it.photo }
        keep(null)
    }

    fun told(some: Map<PhotoRef, BackupStands?>) {
        for ((photo, now) in some) {
            val was = all[photo]
            if (now != was?.stands) listing -= photo
            put(photo, (now ?: apart[photo])?.let { Its(it, was?.size ?: 0, looked = true, was?.video == true) })
        }
        keep(null)
    }

    fun ended(ends: BackupEnds) = BackupSeen.end(ends).let { if (it == null) list.keepSeen(place, source, null, anew) else keep(it) }

    private fun put(photo: PhotoRef, its: Its?) {
        all.remove(photo)?.let { count(it, -1) }
        if (its != null) { all[photo] = its; count(its, 1) }
    }
    private fun count(its: Its, by: Int) {
        counts.merge(its.stands, by, Int::plus)
        if (its.video && its.stands in listOf(BackupStands.TOO_LARGE, BackupStands.NO_ROOM)) videos.merge(its.stands, by, Int::plus)
        if (its.stands == BackupStands.WAITS || its.stands == BackupStands.COMPARES) size += by * its.size
        if (!its.looked) unlooked += by
    }

    private fun keep(end: BackupEnd?) {
        val was = kept ?: BackupSeen.UNSEEN
        // One that stops before it could list anything knows only why.
        val now = if (!listed) was.copy(end = end) else {
            val lost = list.lostOnes(place).filterKeys { it in all }
            // Under the mark they were read at last: by the row as it is now, for a look may have taken it off.
            val same = if (lost.isEmpty()) emptySet() else list.lostMarks(place).filter { (photo, was) -> listing[photo]?.let(mark) == was }.keys
            // No edit took their place.
            val there = lost.filterKeys { all.getValue(it).stands == BackupStands.IN_HUSHOS }
            BackupSeen(counts.filterValues { it > 0 }, size, list.lastLanded(place), end, lost.filter { (photo, why) -> if (why == PhotoLoss.DELETED) photo in there else photo in same }.values.groupingBy { it }.eachCount(),
                there.size, end == BackupEnd.THROUGH || unlooked == 0, videos.filterValues { it > 0 })
        }
        if (was.settled && now.nothingNew(was) && end in GOES_ON) return
        list.keepSeen(place, source, now, anew)
        kept = now
    }

    companion object {
        /* Whatever these leave undone, the next run does by itself. */
        internal val GOES_ON = setOf(null, BackupEnd.LATER, BackupEnd.OFFLINE, BackupEnd.COSTLY, BackupEnd.BATTERY)
    }
}
