package com.hushos.app.ui.photos

import com.hushos.app.data.photos.BackupEnd
import com.hushos.app.data.photos.BackupFound
import com.hushos.app.data.photos.BackupLarge
import com.hushos.app.data.photos.BackupSays
import com.hushos.app.data.photos.BackupStands
import com.hushos.app.data.vault.BackupOpener
import com.hushos.app.ui.drive.formatBytes
import com.hushos.core.BackupHold
import com.hushos.core.PhotoLoss
import com.hushos.core.shownAddress
import java.text.NumberFormat

/*
 * What photo backup's screens show (docs/photos-design.md 3), and every word of it, in one place: the iPhone's
 * BackupState.swift says the same. Nothing here knows how backup works; whoever runs it says which of these it is.
 */
sealed interface BackupStatus {
    /* Nothing is outstanding: said only then. */
    data class Done(val last: String?, val photos: Int) : BackupStatus
    /* It ended, and some photos aren't in HushOS (`waits`; `videos`: how many of them are), or no longer are. `deleted`: by the person, for good. */
    data class Partly(val done: Int, val photos: Int, val lost: List<BackupLoss>, val waits: Map<BackupWait, Int> = emptyMap(), val videos: Map<BackupWait, Int> = emptyMap(), val deleted: Int = 0) : BackupStatus
    /* `reopened`: the last run was cut off and has just begun again, `last` being the day of the one before. */
    data class Sending(val done: Int, val photos: Int, val reopened: String? = null, val wasClosed: Boolean = false, val large: BackupLarge? = null) : BackupStatus
    /* The older photos on this phone are compared with HushOS; nothing of them is sent meanwhile. */
    data class Checking(val done: Int, val photos: Int) : BackupStatus
    /* The older ones that aren't in HushOS, once that is known, and the question about them was put away. What else is wrong is said with it. */
    data class Older(val photos: Int, val lost: List<BackupLoss> = emptyList(), val waits: Map<BackupWait, Int> = emptyMap(), val videos: Map<BackupWait, Int> = emptyMap(), val deleted: Int = 0) : BackupStatus
    /* Nothing is sent or compared for now (the core's `backupHeld`). */
    data class Held(val hold: BackupHold, val photos: Int, val size: String, val large: BackupLarge? = null) : BackupStatus
    /* App lock is on, and HushOS is locked. */
    data object Locked : BackupStatus
    data class Full(val photos: Int) : BackupStatus
    /* Only the photos the person chose may be seen. */
    data class SomePhotos(val photos: Int) : BackupStatus
    /* The phone doesn't let HushOS read them any more. */
    data object Unseen : BackupStatus
    /* Turned on, and nothing is known yet. */
    data object Begun : BackupStatus
    /* The folder new photos go to needs an answer, or word of who can open it. */
    data class Folder(val name: String, val matter: BackupMatter) : BackupStatus
}

/*
 * Why some photos aren't sent while all the others are there. The iPhone has two more, of Live Photos.
 * MAYBE: a file there that doesn't open on this phone may be the very photo. ROOM: one the phone has too little free to
 * get ready. TOO_LARGE: for this server. AGAIN: it couldn't be read or sent, and the next run tries once more.
 */
enum class BackupWait(val anyway: Boolean = false) { MAYBE(anyway = true), ROOM, TOO_LARGE, AGAIN }

/*
 * What the runs found, as the card says it. `day`: a time as words, "Last photo today, 09:12". Null where a question has to be
 * named first, which whoever holds it does.
 */
fun backupStatus(found: BackupFound, folder: String, day: (Long) -> String): BackupStatus? {
    val (seen, asked, _, large) = found
    val waits = mapOf(
        BackupWait.MAYBE to asked.size, BackupWait.ROOM to seen.of(BackupStands.NO_ROOM), BackupWait.TOO_LARGE to seen.of(BackupStands.TOO_LARGE), BackupWait.AGAIN to seen.of(BackupStands.WAITS),
    ).filterValues { it > 0 }
    val videos = mapOf(BackupWait.ROOM to (seen.videos[BackupStands.NO_ROOM] ?: 0), BackupWait.TOO_LARGE to (seen.videos[BackupStands.TOO_LARGE] ?: 0))
    val deleted = seen.lost[PhotoLoss.DELETED] ?: 0
    return when (val says = found.says()) {
        is BackupSays.Done -> BackupStatus.Done(says.last?.let(day), says.photos)
        is BackupSays.Going -> BackupStatus.Sending(says.done, says.photos, large = large)
        is BackupSays.Checking -> BackupStatus.Checking(says.done, says.photos)
        is BackupSays.Held -> BackupStatus.Held(says.hold, says.photos, formatBytes(says.size), large)
        is BackupSays.Full -> BackupStatus.Full(says.photos)
        is BackupSays.Older -> BackupStatus.Older(says.photos, losses(found, folder), waits, videos, deleted)
        is BackupSays.Partly -> BackupStatus.Partly(says.done, says.photos, losses(found, folder), waits, videos, deleted)
        is BackupSays.Stuck -> if (says.why == BackupEnd.PHOTOS_CLOSED) BackupStatus.Unseen else when (says.why) {
            BackupEnd.UNCHECKED -> BackupMatter.Unchecked
            BackupEnd.TRASH -> BackupMatter.InTrash
            BackupEnd.GONE -> BackupMatter.Gone
            BackupEnd.SET_ASIDE -> BackupMatter.CannotAdd
            BackupEnd.PAUSED -> BackupMatter.Paused
            BackupEnd.APP -> BackupMatter.NeedsUpdate
            BackupEnd.SERVER -> BackupMatter.OldServer
            else -> null
        }?.let { BackupStatus.Folder(folder, it) }
    }
}

/* Those somebody deleted or changed, and those whose files are lost or damaged; of each the ones this phone still has first. */
private fun losses(found: BackupFound, folder: String): List<BackupLoss> {
    fun of(theirs: Boolean, onPhone: Boolean): Int {
        fun sum(all: Map<PhotoLoss, Int>) = all.filterKeys { it != PhotoLoss.DELETED && (it == PhotoLoss.LOST_THERE) == theirs }.values.sum()
        return sum(found.seen.lost).let { if (onPhone) it else sum(found.lost) - it }
    }
    return listOf(true, false).flatMap { onPhone -> listOf(BackupLoss.Removed(of(true, onPhone), folder, onPhone), BackupLoss.Unreadable(of(false, onPhone), onPhone)) }.filter { it.photos > 0 }
}

/* Why new photos for the folder wait; all but `Joined`, which only tells. */
sealed interface BackupMatter {
    /* Somebody can open it whom the person hasn't said yes to. `by`: who shared it, when that is known. */
    data class MorePeople(val with: String, val by: String?) : BackupMatter
    /* This phone has just met what the others keep: asked once, naming everyone who can open it. */
    data class NewPhone(val who: String) : BackupMatter
    data class Joined(val name: String, val family: String) : BackupMatter
    data object InTrash : BackupMatter
    data object Gone : BackupMatter
    /* Still there to look at, and nothing can be added. */
    data object CannotAdd : BackupMatter
    data object CannotOpen : BackupMatter
    /* Who can open it couldn't be read: nobody's fault, and nothing to press. */
    data object Unchecked : BackupMatter
    /* The person's other devices keep it in a form this version can't read. */
    data object NeedsUpdate : BackupMatter
    /* A server of the person's own that can't take photos this way yet. */
    data object OldServer : BackupMatter
    /* Another manager of the family paused this person's changes. */
    data object Paused : BackupMatter
}

/* Photos that were in HushOS and no longer are as they were sent. `onPhone`: this phone still has them; false where nobody can say. */
sealed interface BackupLoss {
    val photos: Int
    data class Removed(override val photos: Int, val folder: String, val onPhone: Boolean) : BackupLoss
    /* Their files are lost or damaged there. */
    data class Unreadable(override val photos: Int, val onPhone: Boolean) : BackupLoss
}

/* One line under a card. `anyway`: "Back up anyway" stands under it, for these photos. */
data class BackupReason(val words: String, val anyway: BackupWait? = null)

enum class BackupMark { DONE, SENDING, WAITING, PEOPLE, TRASH, PROBLEM, FULL }

data class BackupCard(
    val mark: BackupMark, val title: String, val line: String? = null, val progress: Float? = null,
    /* The folder a question is about, and who can open it. */
    val folder: Pair<String, String>? = null,
    val reasons: List<BackupReason> = emptyList(),
    /* Only tells: it stays until the person closes it. */
    val closes: Boolean = false,
    /* Whether anything can be said now of who sees new photos: the row that says so goes when not. */
    val whoKnown: Boolean = true,
)

/* `quiet`: never the blue button, where keeping on is what most people want. */
data class BackupAction(val label: String, val act: () -> Unit, val quiet: Boolean = false, val enabled: Boolean = true)

data class BackupPerson(val name: String, val can: String?)

/* A folder new photos could go to. `also`: the person's other phones that use it. `takes`: false where nothing can be added. */
data class BackupFolder(val id: String, val name: String, val also: String? = null, val picked: Boolean = false, val takes: Boolean = true)

/*
 * The folder picker at one place: `name` is null at the top, where the folders stand under whose they are. `family`: whose
 * folder it is, where everyone in it sees what goes there. `lock`: App lock is on, and this folder's photos wait for it. `reading`: what is in it isn't known yet.
 */
data class BackupFolders(val name: String?, val groups: List<Pair<String?, List<BackupFolder>>>, val usable: Boolean, val family: String? = null, val lock: Boolean = false, val reading: Boolean = false,
    /* Whether a folder can be made here: also at the top, in My files, before any is picked. */
    val makes: Boolean = true)

/* The settings as they stand. `who`: who can see the folder's photos, "Only you" only when that is known. `others`: the same while others can.
 * `consent`: before Turn on, all that pressing it says yes to. */
data class BackupRows(
    val what: String, val where: String, val who: String, val others: String? = null, val on: Boolean = true,
    val fromToday: Boolean = false, val videos: Boolean = true, val mobileData: Boolean = false, val consent: List<String> = emptyList(),
)

/* What a press on the rows does. */
class BackupPresses(
    val onBackup: (Boolean) -> Unit = {}, val onWhat: () -> Unit = {}, val onFolder: () -> Unit = {}, val onStart: () -> Unit = {},
    val onWho: () -> Unit = {}, val onVideos: (Boolean) -> Unit = {}, val onMobileData: (Boolean) -> Unit = {},
)

/* What it takes, against the room there is. `room`: how many new photos fit, where all of them don't. */
/* `known`: false while it is being measured. */
data class BackupSize(val photos: Int, val size: String, val free: String, val fits: Boolean, val room: Int? = null, val known: Boolean = true) {
    /* Each line's label, its value, and whether it falls short. */
    fun lines(): List<Triple<String, String, Boolean>> =
        if (photos == 0) listOf(Triple("Space left", free, false))
        else if (fits) listOf(Triple("Photos and videos", count(photos), false), Triple("Size", "About $size", false), Triple("Space left", free, false))
        else listOfNotNull(Triple("All your photos", "About $size", false), Triple("Space left", free, true), room?.let { Triple("Room for", "About ${count(it)} new photos", false) })
}

/* "8,412", as this phone writes numbers. */
private fun count(number: Int): String = NumberFormat.getIntegerInstance().format(number)

object BackupWords {
    private const val WAITING = "New photos are waiting."

    /* Who can see the folder's photos, on its row: "You and Maya", or "Everyone in the family". */
    fun who(all: List<BackupOpener>): String =
        if (all.isEmpty()) "Only you" else if (all.all { it.who.startsWith("family:") }) "Everyone in the family" else joined(listOf("You") + each(all, "the family").map { it.second })
    /* The same in a sentence, without the person: "Sam, and everyone in Lindqvist family, now or later". */
    fun named(all: List<BackupOpener>, family: String?): String {
        val (whole, one) = all.partition { it.who.startsWith("family:") }
        val people = joined(each(one, "").map { it.second })
        return listOfNotNull(people.ifEmpty { null }, "everyone in ${family ?: "the family"}, now or later".takeIf { whole.isNotEmpty() }).joinToString(", and ").let(::begins)
    }
    /* What the person says yes to with a folder others can open: who will see what goes there, by name. */
    fun consent(all: List<BackupOpener>, family: String?): List<String> {
        if (all.isEmpty()) return emptyList()
        val whole = all.any { it.who.startsWith("family:") }
        return listOfNotNull("${named(all, family)}${if (whole) "," else ""} will see new photos, with location and time.", "Anyone in the family can delete them.".takeIf { whole })
    }
    /* Each on a row of their own. What a person may do there isn't in what the phone knows of them. */
    fun people(all: List<BackupOpener>, family: String?): List<BackupPerson> =
        each(all, "").map { (one, name) -> BackupPerson(if (one.who.startsWith("family:")) family ?: "Your family" else begins(name), "Can view".takeIf { one.who.startsWith("link:") }) }
    /*
     * Everybody who can open it, no two people as one: by their addresses, and those of whom there is none are counted. Links are
     * all the same to whoever reads this.
     */
    private fun each(all: List<BackupOpener>, family: String): List<Pair<BackupOpener, String>> {
        val once = all.distinctBy { it.who }.map { it to opener(it, family) }
        return once.groupBy { it.second }.map { (name, its) ->
            its.first().first to if (its.size == 1 || !its.first().first.who.startsWith("person:")) name else if (name == SOMEBODY) "${its.size} people" else "${its.size} people called $name"
        }
    }
    /* As a line begins; an address stays as it is. */
    private fun begins(words: String) = if ('@' in words.substringBefore(' ')) words else words.replaceFirstChar(Char::uppercase)
    private const val SOMEBODY = "somebody"
    private fun opener(one: BackupOpener, family: String) = when {
        one.who.startsWith("family:") -> "everyone in $family"
        one.who.startsWith("link:") -> "anyone with the link"
        // By the address, never by a name: nobody but they themselves ever gave one.
        else -> one.email?.let(::shownAddress) ?: SOMEBODY
    }
    private fun joined(all: List<String>) = if (all.size < 2) all.joinToString("") else all.dropLast(1).joinToString(", ") + " and " + all.last()

    fun older(photos: Int) = if (photos == 1) "1 photo isn’t in HushOS" else "${count(photos)} photos aren’t in HushOS"

    private fun reasons(lost: List<BackupLoss>, waits: Map<BackupWait, Int>, videos: Map<BackupWait, Int>) =
        lost.map { BackupReason(loss(it)) } + waits.map { (why, photos) -> BackupReason(waits(why, photos, videos[why] ?: 0), why.takeIf { it.anyway }) }

    private fun deleted(photos: Int) = if (photos == 0) null else "${count(photos)} deleted in HushOS"

    /* What the phone shows while nobody looks at HushOS, a title and a line: no name, for anyone may read it. */
    val ASKS = "New photos are waiting" to "Backup needs your answer."
    val WEEK = "Photos haven’t been backed up for a week" to "Open HushOS."

    fun card(status: BackupStatus): BackupCard = when (status) {
        is BackupStatus.Done -> BackupCard(BackupMark.DONE, "Backed up", listOfNotNull(status.last, items(status.photos)).joinToString(" · "))
        is BackupStatus.Partly -> BackupCard(
            // Only photos the person deleted, or that may be there already: nothing went wrong with them.
            if (status.lost.isNotEmpty() || (status.waits.keys - BackupWait.MAYBE).isNotEmpty()) BackupMark.PROBLEM else if (status.waits.isNotEmpty()) BackupMark.WAITING else if (status.deleted > 0) BackupMark.DONE else BackupMark.PROBLEM,
            "${count(status.done)} of ${count(status.photos)} backed up", deleted(status.deleted),
            reasons = reasons(status.lost, status.waits, status.videos),
        )
        is BackupStatus.Sending -> BackupCard(BackupMark.SENDING, "Backing up", listOfNotNull(
            // None counted yet.
            ("${count(status.done)} of ${count(status.photos)} · " + (status.reopened?.let { "last backed up $it" } ?: "newest first")).takeIf { status.photos > 0 },
            status.large?.let(::large),
            "HushOS was closed. Open it now and then.".takeIf { status.wasClosed },
        ).joinToString("\n").ifEmpty { null }, part(status.done, status.photos))
        is BackupStatus.Checking -> BackupCard(BackupMark.SENDING, "Checking older photos", "${count(status.done)} of ${count(status.photos)}", part(status.done, status.photos))
        is BackupStatus.Older -> BackupCard(BackupMark.WAITING, older(status.photos), listOfNotNull("Some may be photos you deleted there.", deleted(status.deleted)).joinToString("\n"), reasons = reasons(status.lost, status.waits, status.videos))
        is BackupStatus.Held -> BackupCard(BackupMark.WAITING, when (status.hold) {
            BackupHold.OFFLINE -> "Waiting for a connection"
            BackupHold.COSTLY -> "Waiting for Wi-Fi"
            BackupHold.BATTERY -> "Waiting for more battery"
        }, listOfNotNull("${count(status.photos)} waiting, ${status.size}".takeIf { status.photos > 0 }, status.large?.let(::large)).joinToString("\n"))
        BackupStatus.Locked -> BackupCard(BackupMark.WAITING, "Waiting until you unlock HushOS")
        is BackupStatus.Full -> BackupCard(BackupMark.FULL, "HushOS is full", if (status.photos == 1) "1 photo or video isn’t backed up." else "${items(status.photos)} aren’t backed up.")
        is BackupStatus.SomePhotos -> BackupCard(BackupMark.PROBLEM, "Only the photos you chose", "New photos won’t be backed up.")
        BackupStatus.Unseen -> BackupCard(BackupMark.PROBLEM, "HushOS can’t see your photos", WAITING)
        BackupStatus.Begun -> BackupCard(BackupMark.SENDING, "Backing up")
        is BackupStatus.Folder -> folder(status.name, status.matter)
    }

    /* What the person should know before new photos go to this folder: nothing for one only they can open. */
    fun notes(at: BackupFolders): List<String> = listOfNotNull(
        at.family?.let { "Everyone in $it, now or later, will see new photos, with location and time." },
        at.family?.let { "Anyone in the family can delete them." },
        "Backs up here only while HushOS is unlocked.".takeIf { at.lock },
    )

    private fun folder(name: String, matter: BackupMatter): BackupCard = when (matter) {
        is BackupMatter.MorePeople -> BackupCard(BackupMark.PEOPLE, "More people can see $name", "${matter.by ?: "Someone"} shared it with ${matter.with}. $WAITING")
        is BackupMatter.NewPhone -> BackupCard(BackupMark.PEOPLE, "Keep backing up to this folder?", "$WAITING The people below will see them, with location and time.", folder = name to matter.who)
        is BackupMatter.Joined -> BackupCard(BackupMark.PEOPLE, "${matter.name} can now see $name", "New in ${matter.family}.", closes = true)
        BackupMatter.InTrash -> BackupCard(BackupMark.TRASH, "Your backup folder is in the Trash", WAITING)
        BackupMatter.Gone -> BackupCard(BackupMark.PROBLEM, "Your backup folder is gone", WAITING, whoKnown = false)
        BackupMatter.CannotAdd -> BackupCard(BackupMark.PROBLEM, "You can’t add to $name any more", WAITING)
        BackupMatter.CannotOpen -> BackupCard(BackupMark.PROBLEM, "You can’t open $name any more", WAITING, whoKnown = false)
        BackupMatter.Unchecked -> BackupCard(BackupMark.WAITING, "Couldn’t check who can open $name", "New photos wait until HushOS can.", whoKnown = false)
        BackupMatter.NeedsUpdate -> BackupCard(BackupMark.WAITING, "Update HushOS", "To keep backing up to $name.")
        BackupMatter.OldServer -> BackupCard(BackupMark.WAITING, "This server needs an update", WAITING)
        BackupMatter.Paused -> BackupCard(BackupMark.WAITING, "New photos are waiting", "Another manager paused your changes in this family for now.")
    }

    private fun loss(loss: BackupLoss): String = when (loss) {
        is BackupLoss.Removed -> "${if (loss.photos == 1) "1 backed-up photo was" else "${count(loss.photos)} backed-up photos were"} deleted or changed in ${loss.folder}.${still(loss.photos, loss.onPhone)}"
        is BackupLoss.Unreadable -> "HushOS can’t open ${if (loss.photos == 1) "1 backed-up photo" else "${count(loss.photos)} backed-up photos"}.${still(loss.photos, loss.onPhone)}"
    }

    private fun waits(why: BackupWait, photos: Int, videos: Int) = when (why) {
        BackupWait.MAYBE ->
            if (photos == 1) "1 photo may already be in HushOS, in a file that can’t be opened here."
            else "${count(photos)} photos may already be in HushOS, in files that can’t be opened here."
        BackupWait.ROOM ->
            if (photos == 1) "${kind(1, videos)} is waiting: this phone doesn’t have enough free space to get it ready."
            else "${kind(photos, videos)} are waiting: this phone doesn’t have enough free space to get them ready."
        BackupWait.TOO_LARGE -> "${kind(photos, videos)} ${if (photos == 1) "is" else "are"} too large for this server."
        BackupWait.AGAIN -> if (photos == 1) "1 photo couldn’t be sent. HushOS will try again." else "${count(photos)} photos couldn’t be sent. HushOS will try again."
    }

    /* What they are, where the reason fits either. A Live Photo is a photo. */
    private fun kind(all: Int, videos: Int): String {
        val one = when (videos) { 0 -> "photo"; all -> "video"; else -> "item" }
        return if (all == 1) "1 $one" else "${count(all)} ${one}s"
    }

    /* "1 video, 1.2 of 5 GB". */
    private fun large(its: BackupLarge): String {
        val (sent, size) = listOf(its.sent, its.size).map { formatBytes(it).replace(".0 ", " ") }
        val of = if (sent.substringAfterLast(' ') == size.substringAfterLast(' ')) sent.substringBeforeLast(' ') else sent
        return "${if (its.videos == 1) "1 video" else "${count(its.videos)} videos"}, $of of $size"
    }

    private fun still(photos: Int, onPhone: Boolean) =
        if (!onPhone) "" else if (photos == 1) " It’s still on this phone." else " They’re still on this phone."

    private fun items(photos: Int) = if (photos == 1) "1 photo or video" else "${count(photos)} photos and videos"
    private fun part(done: Int, all: Int) = if (all <= 0) 0f else done.toFloat() / all
}
