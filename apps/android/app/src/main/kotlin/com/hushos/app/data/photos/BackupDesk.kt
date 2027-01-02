package com.hushos.app.data.photos

import android.content.Context
import android.net.Uri
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.NameOrder
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.StoreUnread
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.jobVault
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.BackupDecision
import com.hushos.app.data.vault.BackupOpener
import com.hushos.app.data.vault.BackupQuestion
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.BackupSpot
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyOf
import com.hushos.core.BackupHold
import com.hushos.core.BackupPlace
import com.hushos.core.BackupState
import com.hushos.core.backupHeld
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/* Who can open the folder photos go to. Never "nobody" where it couldn't be read. */
sealed interface BackupAudience {
    data object OnlyYou : BackupAudience
    data class Others(val who: List<BackupOpener>) : BackupAudience
    data object Unknown : BackupAudience
}

/* What photos wait for, of the person: an answer, a folder chosen again (the record can't be read), or a newer app. */
sealed interface BackupAsks {
    data class Question(val question: BackupQuestion) : BackupAsks
    data object Again : BackupAsks
    data object Update : BackupAsks
}

/* Backup on this phone, for its screens. `place` is null until a folder is chosen, `folder` its name where that is known now. */
data class BackupView(
    val choice: BackupChoice, val place: BackupPlace?, val folder: String?, val audience: BackupAudience, val found: BackupFound?, val asks: BackupAsks?,
    /* The family whose folder it is. */
    val group: String? = null,
    /* Those of the picked folders that couldn't be read any more. */
    val closed: List<Uri> = emptyList(),
)

/* What the person chooses before Turn on. */
data class BackupDraft(val choice: BackupChoice = BackupChoice(emptyList(), mobileData = false), val goal: BackupGoal? = null, val fromToday: Boolean = false)

/* A folder photos could go to. `place` is null for one that is made as backup is turned on; `question`: who can open it (`BackupDesk.question`). */
data class BackupGoal(val name: String, val place: BackupPlace? = null, val group: String? = null, val question: BackupQuestion? = null, val unknown: Boolean = false)

/* What turning backup on would take. `photos`: those that HushOS hasn't got, as far as the phone knows. `about`: the library doesn't say how large each is. */
data class BackupTakes(val photos: Int, val bytes: Long, val about: Boolean = false) {
    companion object {
        /* What one takes whose size nobody says (docs/photos-design.md 3.2). */
        const val PHOTO = 3L shl 20
        const val VIDEO = 60L shl 20
    }
}

/*
 * Everything the backup screens ask for and change (docs/photos-design.md 3.2, 3.3), in one place and without a screen, so that
 * they only draw it. Every call may read the disk or ask the server: none on the main thread. A run does the sending
 * (`PhotoBackup`). Nothing opens these screens yet.
 */
class BackupDesk internal constructor(
    private val context: Context, private val phone: (() -> BackupChoice?) -> BackupPhone = { ThisPhone(context, choice = it) },
    /* As in `PhotoBackup.run`. */
    private val vaultFor: (family: Boolean) -> Vault? = { jobVault(context, it) },
) {
    /* Null where nobody is signed in. Where a drive can't be opened just now, that is no answer: nothing is off for it. */
    private fun own(): Vault? = vaultFor(false) ?: if (Shared.sessionForSure(context) == null) null else throw StoreUnread()
    private fun choice(user: String) = Shared.photoBackup(context, user)
    private fun list(vault: Vault) = PhotoList(context, vault.mirror, vault.api.session.userId)
    private fun target(place: BackupPlace) = PhotoTarget(place.space, place.folder, open = false)
    /* Going through a large library takes a while: only in this session, and with the app open. */
    private fun standing(vault: Vault): () -> Unit = { vault.standing(); AppLock.requireOpen(context) }
    /* As a pass reads it (`BackupChoice.besides`): one inside another picked folder is counted by itself. */
    private fun library(folder: Uri, list: PhotoList, choice: BackupChoice) = PickedFolder(context.contentResolver, folder, list::keyed, besides = choice.besides(folder))

    /* Null while backup is off, or nobody is signed in. Without the server it says what the phone knows. */
    fun look(): BackupView? {
        val own = own() ?: return null
        val user = own.api.session.userId
        val choice = choice(user) ?: return null
        val list = list(own)
        val place = (try { own.backup.places() } catch (error: Exception) { error.rethrowIfCancelled(); own.backup.lastPlaces() }).firstOrNull()
            ?: return BackupView(choice, null, null, BackupAudience.Unknown, null, null)
        val found = list.found(target(place), choice.folders.map { library(it, list, choice).source })?.let { it.copy(seen = now(it.seen, user)) }
        val vault = try { PhotoBackup.vaultOf(place, own, list, vaultFor) } catch (error: Exception) { error.rethrowIfCancelled(); null }
        val audience = try { vault?.let { audience(it.backup.questionAdding(place)) } } catch (error: Exception) { error.rethrowIfCancelled(); null }
        val asks = if (found?.seen?.end != BackupEnd.ASKS && found?.seen?.end != BackupEnd.UNSURE) null else try { vault?.let { asks(it, place) } } catch (error: Exception) { error.rethrowIfCancelled(); null }
        return BackupView(choice, place, vault?.item(place.space, place.folder)?.name, audience ?: BackupAudience.Unknown, found, asks, group(list, own, place.space),
            choice.folders.filter { list.seen(target(place), library(it, list, choice).source)?.end == BackupEnd.PHOTOS_CLOSED })
    }
    private fun group(list: PhotoList, own: Vault, space: String) = if (space.equals(own.workspaceId, ignoreCase = true)) null else list.family(space) ?: own.familyOf(space)

    private fun audience(question: BackupQuestion?) = question?.let { BackupAudience.Others(it.folders.flatMap { one -> one.who }) } ?: BackupAudience.OnlyYou

    private fun asks(vault: Vault, place: BackupPlace): BackupAsks? {
        val check = vault.backup.check(listOf(BackupSpot(place)))
        return when (val decision = check.decisions.values.first()) {
            BackupDecision.Ask -> check.question?.let(BackupAsks::Question)
            is BackupDecision.Wait -> when (decision.state) {
                BackupState.OLDER, BackupState.BROKEN -> BackupAsks.Again
                BackupState.LATER -> BackupAsks.Update
                else -> null
            }
            BackupDecision.WaitUnknown -> BackupAsks.Update
            is BackupDecision.Go -> null
        }
    }

    /*
     * What the phone waits for is asked now, and not of the last run: Android starts none without Wi-Fi, so nothing would say
     * that this is why, and one that ended for want of it would go on saying so at home.
     */
    private fun now(seen: BackupSeen, user: String): BackupSeen {
        if (seen.end != null && seen.end !in setOf(BackupEnd.OFFLINE, BackupEnd.COSTLY, BackupEnd.BATTERY, BackupEnd.LATER)) return seen
        val held = if (BackupRun.running) null else phone { choice(user) }.let { backupHeld(it.now(), it.mobileData) }
        return seen.copy(end = when (held) {
            BackupHold.OFFLINE -> BackupEnd.OFFLINE
            BackupHold.COSTLY -> BackupEnd.COSTLY
            BackupHold.BATTERY -> BackupEnd.BATTERY
            null -> null
        })
    }

    /* The size of it all, for Turn on: nothing is kept by asking. PhotosClosed where a folder can't be read. */
    fun takes(choice: BackupChoice, place: BackupPlace? = null): BackupTakes {
        val own = vaultFor(false) ?: throw PhotosClosed()
        val list = list(own)
        val marks = place?.let { list.knownMarks(target(it)) }.orEmpty()
        val may = standing(own)
        val all = choice.folders.flatMap { folder -> library(folder, list, choice).let { missing(it, it.photos(may), marks, may) } }.distinctBy { it.photo }.filter { choice.videos || !it.isVideo }
        return BackupTakes(all.size, all.sumOf { it.size ?: if (it.isVideo) BackupTakes.VIDEO else BackupTakes.PHOTO }, about = all.any { it.size == null })
    }
    /* Those of these that HushOS hasn't got as they are now, by the phone's own list: one that was edited since is another. */
    private fun missing(from: PickedFolder, photos: List<PickedPhoto>, marks: Map<PhotoRef, String?>, may: () -> Unit) = photos.filter { one -> may(); marks[one.photo].let { it == null || it != from.markOf(one) } }

    /*
     * Where photos would go if the person picks nothing: the folder their other phones use, or Photos in My files, which isn't
     * made by asking.
     */
    fun suggested(): BackupGoal {
        val own = vaultFor(false) ?: throw PhotosClosed()
        val list = list(own)
        for (place in try { own.backup.others().entries.sortedWith(compareBy({ -it.value.size }, { it.key.folder })).map { it.key } } catch (error: Exception) { error.rethrowIfCancelled(); emptyList() }) {
            // One that is gone, or can't be opened now, isn't suggested.
            try {
                val vault = PhotoBackup.vaultOf(place, own, list, vaultFor) ?: continue
                if (vault === own) own.listChildren(place.folder)
                val folder = vault.item(place.space, place.folder)?.takeIf { it.isFolder && it.node.trashedAt == null } ?: continue
                return goal(place, group(list, own, place.space), folder.name)
            } catch (error: Exception) { error.rethrowIfCancelled() }
        }
        return photos(own)?.let { goal(BackupPlace(own.workspaceId, it), null, PHOTOS) } ?: BackupGoal(PHOTOS)
    }
    /* `place` as the choices show it. */
    fun goal(place: BackupPlace, group: String?, name: String): BackupGoal =
        try { BackupGoal(name, place, group, question(place, group)) } catch (error: Exception) { error.rethrowIfCancelled(); BackupGoal(name, place, group, unknown = true) }

    private fun photos(vault: Vault) = vault.listChildren(vault.rootId).filter { it.isFolder && it.node.trashedAt == null && it.name == PHOTOS }.sortedWith(NameOrder.rows).firstOrNull()?.id
    /* Photos in My files, one that is there or a new one. */
    fun photosFolder(): BackupPlace {
        val vault = vaultFor(false) ?: throw PhotosClosed()
        return BackupPlace(vault.workspaceId, photos(vault) ?: vault.createFolder(vault.rootId, PHOTOS).id)
    }

    /* The other phones that back up, by their folders. */
    fun others(): Map<BackupPlace, List<String>> = (vaultFor(false) ?: throw PhotosClosed()).backup.others()

    /* The folder out of the Trash again; false where it lies in one that is there itself, or isn't the person's to put back. */
    fun putBack(place: BackupPlace): Boolean {
        val own = own() ?: return false
        val group = group(list(own), own, place.space)
        val vault = if (group == null) own else (vaultFor(true) ?: throw StoreUnread()).also { FamilyUploads.open(it, group, place.space, null) }
        val entry = (if (group == null) vault.trash() else vault.familyTrash(place.space).rows).firstOrNull { it.item.id.equals(place.folder, ignoreCase = true) && !it.parentTrashed } ?: return false
        vault.restore(entry)
        PhotoBackup.once(context, asked = false)
        return true
    }

    /* Who can open it, before it is chosen; null where nobody else can. */
    fun question(place: BackupPlace, group: String?): BackupQuestion? = open(place, group).backup.questionAdding(place)

    /*
     * Turned on, or another folder chosen: `fromToday` sends only what comes from now on. The older photos are asked about
     * where HushOS may have had them before, on another phone, before a reinstall or in another folder: they go only once the
     * person says so. `answering`: what `question` gave, as it was shown. One choice at a time: until its answer is in, the list
     * of the older photos is its own. Turned off meanwhile, it stays off: that was the person's last word.
     */
    fun choose(choice: BackupChoice, place: BackupPlace, group: String?, answering: BackupQuestion?, fromToday: Boolean): BackupSaved {
        val since = offs
        return CHOICES.withLock { chooses(choice, place, group, answering, fromToday, since) }
    }
    private fun chooses(choice: BackupChoice, place: BackupPlace, group: String?, answering: BackupQuestion?, fromToday: Boolean, since: Int): BackupSaved {
        val vault = open(place, group)
        val user = vault.api.session.userId
        val list = list(vault)
        val before = vault.backup.everChosen()
        val here = vault.backup.lastPlaces().any { it.space.equals(place.space, ignoreCase = true) && it.folder.equals(place.folder, ignoreCase = true) } && choice(user) != null
        if (group != null) list.keepFamily(place.space, group)
        val may = standing(vault)
        val photos = choice.folders.map { folder -> library(folder, list, choice).let { it to it.photos(may) } }
        if (!here) list.keepOlder(target(place), if (before || fromToday) {
            val marks = list.knownMarks(target(place))
            // And one whose file isn't whole yet is here already.
            photos.flatMap { (from, all) -> missing(from, all, marks, may).map { it.photo } + from.unlisted }
        } else emptyList(), off = fromToday)
        fun save() = vault.backup.choose(Auth.deviceName(context), answering, then = {
            // On before anybody else may write the record: a job that still tidies up after the last time finds it on (`leaveRecord`).
            // And its folder from now on, not from the first pass: another device may move it before one can begin.
            synchronized(OFFS) {
                if (offs != since) throw TurnedOff()
                // The same person may be signed in again by now: that session chose nothing.
                vault.standing()
                write(user, choice)
                list.chose(target(place))
            }
        }) { if (offs != since) throw TurnedOff() else listOf(place) }
        // A record that looks broken is read once more before that is believed.
        // Off: the record hears of it from `turnOff`, whose write of it comes after this one.
        val saved = try { save().let { if (it == BackupSaved.Wait(BackupState.AGAIN)) save() else it } } catch (_: TurnedOff) { return BackupSaved.Off }
        if (saved == BackupSaved.Saved) {
            // What there is to do is said from now on, also where the first run has to wait.
            for ((from, all) in photos) BackupWatch(list, target(place), from).listed(list.wanted(target(place), all, choice.videos))
            // Before `follow`, which goes on with the week that is kept. Where this one can't be, the first pass sets it.
            PhotoBackup.wentThrough(context, vault.api.session)
            begin(choice)
        }
        return saved
    }

    /* Off on this phone. What is in HushOS stays, and what was on its way is let go of. */
    fun turnOff() {
        val own = own() ?: return
        val user = own.api.session.userId
        // The record is owed first: whatever stops this, a job tells it. A choice still on its way is over (`choose`).
        synchronized(OFFS) {
            list(own).owes(true)
            write(user, null)
            offs++
        }
        begin(null)
        PhotoBackup.off(context, own.api.session)
        try { PhotoBackup.leaveRecord(own, list(own)) { choice(user) == null } } catch (error: Exception) { error.rethrowIfCancelled() }
    }
    /* Backup was turned off after the choice was made. */
    private class TurnedOff : Exception()

    /* Mobile data, videos or the picked folders. */
    fun change(to: (BackupChoice) -> BackupChoice) {
        val user = Shared.sessionForSure(context)?.userId ?: return
        val was = choice(user) ?: return
        val now = to(was)
        write(user, now)
        // After the choice: whoever lists by the one before finds that there is more by now.
        if (now.more(was)) own()?.let(::list)?.looksAnew()
        begin(now)
    }
    private fun write(user: String, choice: BackupChoice?) {
        check(Shared.writePhotoBackup(context, user, choice)) { "This couldn’t be saved on this phone." }
        PickedFolder.release(context, but = choice?.folders.orEmpty())
    }
    /* The folders picked for a setup are these now: any other that backup doesn't use is given back. */
    fun picked(folders: List<Uri>) {
        val saved = try { Shared.sessionForSure(context)?.userId?.let(::choice)?.folders.orEmpty() } catch (_: ChoiceUnread) { return } catch (_: StoreUnread) { return }
        PickedFolder.release(context, but = saved + folders)
    }
    private fun begin(choice: BackupChoice?) {
        PhotoBackup.follow(context)
        if (choice != null) PhotoBackup.once(context, asked = false)
    }

    /* "Keep backing up here". */
    fun answer(question: BackupQuestion, group: String?): BackupSaved {
        val place = question.folders.first().place
        return open(place, group).backup.answer(question).also { if (it == BackupSaved.Saved) PhotoBackup.once(context, asked = false) }
    }

    /* "Choose again", for a record nobody can read: the folder itself is asked about next. */
    fun startAgain(): BackupSaved = (vaultFor(false) ?: throw PhotosClosed()).backup.startAgain(Auth.deviceName(context)).also { if (it == BackupSaved.Saved) PhotoBackup.once(context, asked = false) }

    /* "Back up anyway", to the photos the screen counted. */
    fun anyway(place: BackupPlace, asked: List<AskedPhoto>) {
        list(own() ?: return).anyway(target(place), asked)
        PhotoBackup.once(context, asked = true)
    }

    /* "Back up all", or "Only new ones": from this moment those wait like any other, or aren't counted any more. */
    fun older(view: BackupView, all: Boolean) {
        val own = own() ?: return
        val list = list(own)
        val place = target(view.place ?: return)
        list.answerOlder(place, all)
        for (folder in view.choice.folders) library(folder, list, view.choice).let { from ->
            if (all) try { list(own).let { BackupWatch(it, place, from).listed(it.wanted(place, from.photos(standing(own)), view.choice.videos)) } } catch (_: PhotosClosed) {}
            else list.seen(place, from.source)?.let { list.keepSeen(place, from.source, it.copy(counts = it.counts - BackupStands.OLDER), list.anew()) }
        }
        PhotoBackup.once(context, asked = all)
    }

    private fun open(place: BackupPlace, group: String?): Vault =
        if (group == null) vaultFor(false) ?: throw PhotosClosed()
        else (vaultFor(true) ?: throw PhotosClosed()).also { FamilyUploads.open(it, group, place.space, place.folder) }

    companion object {
        const val PHOTOS = "Photos"
        private val CHOICES = ReentrantLock()
        /* Held while a choice is written down. How often backup was turned off since the app began: no choice outlives the app. */
        private val OFFS = Any()
        @Volatile private var offs = 0
    }
}
