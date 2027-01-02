package com.hushos.app.data.photos

import android.content.Context
import android.database.sqlite.SQLiteException
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.PowerManager
import android.provider.DocumentsContract
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkInfo
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.StoreUnread
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.hushos.app.data.FamilyWalkWork
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.jobVault
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.BackupOpener
import com.hushos.app.data.vault.BackupQuestion
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.dropBackup
import com.hushos.app.data.vault.dropUnheard
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.leftBackups
import com.hushos.core.BackupNow
import com.hushos.core.BackupPlace
import com.hushos.core.BackupStop
import com.hushos.core.backupHeld
import java.time.LocalTime
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/*
 * What the person chose for this phone alone as they turned photo backup on: the picked folders, as Android names them, and
 * whether it may use mobile data, and whether videos go too. Where the photos go is in the backup record (`Backup.places`). A folder's name is in it, so
 * it lies where the session does, under the Keystore's key, and goes with the account (`Shared.photoBackup`). `turns`: another
 * word each time a folder is picked, written with the choice. What was on its way before a folder was taken off the list isn't
 * gone on with once it is picked again: the person may have deleted the photo in between. `leftOut`: by each folder, those that
 * were taken off the list while it was on it. Where one lies inside it, its photos stay out.
 */
data class BackupChoice(val folders: List<Uri>, val mobileData: Boolean, val turns: Map<Uri, String> = emptyMap(), val videos: Boolean = true, val leftOut: Map<Uri, Set<Uri>> = emptyMap()) {
    /* `inPlaceOf`: one that can't be read any more, chosen again. */
    fun with(folder: Uri, inPlaceOf: Uri? = null): BackupChoice =
        if (folder in folders) this else copy(folders = if (inPlaceOf in folders) folders.map { if (it == inPlaceOf) folder else it } else folders + folder, leftOut = (leftOut - setOfNotNull(inPlaceOf)).mapValues { (_, out) -> out - folder })
    fun without(folder: Uri): BackupChoice = (folders - folder).let { left -> copy(folders = left, leftOut = left.associateWith { leftOut[it].orEmpty() + folder }) }
    /* Whether it takes more photos than `last` did. */
    internal fun more(last: BackupChoice) = videos && !last.videos || folders.any { it !in last.folders }

    fun record(): JSONObject = JSONObject().put("folders", JSONArray(folders.map(Uri::toString))).put("mobileData", mobileData).put("videos", videos)
        .put("turns", JSONObject().also { all -> for ((folder, turn) in turns) all.put(folder.toString(), turn) })
        .put("leftOut", JSONObject().also { all -> for ((folder, out) in leftOut) all.put(folder.toString(), JSONArray(out.map(Uri::toString))) })
    /* As it is kept. A folder inside another one is backed up with it, and would be counted twice. */
    internal fun after(last: BackupChoice?): BackupChoice = copy(turns = folders.associateWith { last?.turns?.get(it) ?: UUID.randomUUID().toString() })
    /* The others by the ids their own app gives them: one that lies inside `folder` is read by itself, or not at all, and never with it. */
    internal fun besides(folder: Uri): Set<String> = (folders + leftOut[folder].orEmpty()).filter { it != folder && it.authority == folder.authority }.mapTo(HashSet(), DocumentsContract::getTreeDocumentId)
    /* Whether each folder of `last` is on the list, and was all the time. */
    internal fun keeps(last: BackupChoice) = last.folders.all { it in folders && turns[it] == last.turns[it] }

    companion object {
        fun from(record: JSONObject) = BackupChoice(uris(record.getJSONArray("folders")), record.getBoolean("mobileData"),
            record.getJSONObject("turns").let { all -> all.keys().asSequence().associate { Uri.parse(it) to all.getString(it) } }, record.optBoolean("videos", true),
            record.optJSONObject("leftOut")?.let { all -> all.keys().asSequence().associate { Uri.parse(it) to uris(all.getJSONArray(it)).toSet() } }.orEmpty())
        private fun uris(all: JSONArray) = List(all.length()) { Uri.parse(all.getString(it)) }
    }
}

/* The choice can't be read just now. Nothing is cancelled or let go of by that, and nothing begun: a later look may read it. */
class ChoiceUnread : StoreUnread()

/* The phone a photo backup runs on. `choice` is asked for anew each time: mobile data is taken back at once. `asked`: the person pressed Back up now. */
class ThisPhone(private val context: Context, private val asked: Boolean = false, private val choice: () -> BackupChoice?) : BackupPhone {
    private val network = context.getSystemService(ConnectivityManager::class.java)
    private val power = context.getSystemService(PowerManager::class.java)

    override fun now() = BackupNow(
        // Mobile data is that also where the plan has no limit, and Android calls it free.
        online = network?.activeNetwork != null,
        costly = network == null || network.isActiveNetworkMetered || network.getNetworkCapabilities(network.activeNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true,
        low = low || power?.isPowerSaveMode == true, asked = asked,
    )
    override val mobileData get() = runCatching(choice).getOrNull()?.mobileData == true

    // Android keeps its last word on the battery for whoever asks.
    private val battery: Intent? get() = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    override val charging get() = plugged(battery)
    private fun plugged(its: Intent?) = (its?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
    /* A fifth or less, as on the iPhone. */
    private val low: Boolean get() {
        val its = battery ?: return false
        val (level, full) = its.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) to its.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        return !plugged(its) && level >= 0 && full > 0 && level * 5 <= full
    }

    override val hour get() = LocalTime.now().hour
    override val room: Long? get() = context.filesDir.usableSpace
}

/*
 * Photo backup while the app is closed (docs/photos-design.md 3.1): a look every hour, and one at once when the app asks. As with
 * every other job, Android stops one after about ten minutes. What was sent by then is kept, and the next goes on with it, the
 * newest photos first.
 *
 * Nothing turns it on yet: `follow` does something only once a `BackupChoice` is kept.
 */
object PhotoBackup {
    const val TAG = "photo-backup"
    private const val HOURLY = "photo-backup-hourly"
    private const val ONCE = "photo-backup-once"
    private const val WEEK = "photo-backup-week"
    private const val WEEK_MS = 7 * 24 * 60 * 60_000L
    internal const val SESSION = "session"
    internal const val ASKED = "asked"
    internal const val DUE = "due"

    enum class Outcome { DONE, RETRY }

    /* By their session, names and all: one that ended never cancels or keeps another's jobs. */
    private fun sessionTag(key: String) = "$TAG:$key"

    /* After the choice changed, and as the app starts. */
    fun follow(context: Context) {
        val session = Shared.session(context) ?: return
        val work = WorkManager.getInstance(context)
        val choice = try { Shared.photoBackup(context, session.userId) } catch (_: ChoiceUnread) { return }
        if (choice == null || choice.folders.isEmpty()) {
            work.cancelAllWorkByTag(sessionTag(FamilyWalkWork.sessionKey(session)))
            // Where that can't be written, nothing is said all the same while backup is off, and the next start tries again.
            try { forIts(context, session) { Shared.writePhotoWeek(context, session.userId, null) } } catch (_: StoreUnread) {}
            // What is partly there holds room at the server until it is let go of.
            if (PhotoList.anyWaiting(context)) enqueue(context, session, asked = false, ExistingWorkPolicy.REPLACE, NetworkType.CONNECTED)
            return
        }
        val conditions = Constraints.Builder().setRequiredNetworkType(network(choice)).setRequiresBatteryNotLow(true).build()
        val key = FamilyWalkWork.sessionKey(session)
        work.enqueueUniquePeriodicWork("$HOURLY:$key", ExistingPeriodicWorkPolicy.UPDATE, PeriodicWorkRequestBuilder<PhotoBackupWorker>(1, TimeUnit.HOURS)
            .setConstraints(conditions).addTag(TAG).addTag(sessionTag(key)).setInputData(workDataOf(SESSION to key)).build())
        // Signed in anew, the account has no job of its own yet, and what is left of its week goes on.
        try { forIts(context, session) { Shared.photoWeek(context, session.userId)?.let { remind(context, key, it, ExistingWorkPolicy.KEEP) } } } catch (_: StoreUnread) {
            // The job looks again, until it can be told.
            remind(context, key, null, ExistingWorkPolicy.KEEP)
        }
    }

    /*
     * The app lock opened: what waited goes on now, and not at the next hour. After a job that runs, for one that heard of the
     * lock may still be on its way out; one that waits goes by itself, and may be one the person asked for.
     */
    fun goOn(context: Context) {
        follow(context)
        val key = FamilyWalkWork.sessionKey(Shared.session(context) ?: return)
        val there = WorkManager.getInstance(context).getWorkInfosForUniqueWork("$ONCE:$key").get().map { it.state }
        if (there.none { it == WorkInfo.State.ENQUEUED || it == WorkInfo.State.BLOCKED }) once(context, asked = false, ExistingWorkPolicy.APPEND_OR_REPLACE)
    }

    /* Now. `asked`: by the person, so a low battery doesn't hold it up, and it takes the place of one that wasn't. */
    fun once(context: Context, asked: Boolean, policy: ExistingWorkPolicy = if (asked) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP) {
        val session = Shared.session(context) ?: return
        // Not to be read just now: the job looks again.
        val network = try { network(Shared.photoBackup(context, session.userId)?.takeIf { it.folders.isNotEmpty() } ?: return) } catch (_: ChoiceUnread) { NetworkType.UNMETERED }
        enqueue(context, session, asked, policy, network)
    }

    /* A session that is over: its hourly look would come for ever, and do nothing. */
    internal fun over(context: Context, key: String) { WorkManager.getInstance(context).cancelAllWorkByTag(sessionTag(key)) }

    /*
     * Backup got to its end, or was turned on, in this session: that it hasn't for a week is said a week from now, unless this
     * comes again. The day is kept with the account, for a job goes with its session (`follow`). False where it couldn't be: the
     * one before stands, and the next pass has to say this again.
     */
    internal fun wentThrough(context: Context, session: Shared.Session): Boolean = try {
        forIts(context, session) {
            BackupNotices.clear(context)
            val now = Reservations.now()
            val kept = Shared.writePhotoWeek(context, session.userId, now + WEEK_MS)
            if (kept) remind(context, FamilyWalkWork.sessionKey(session), now + WEEK_MS, ExistingWorkPolicy.REPLACE, now)
            kept
        } != false
    } catch (_: StoreUnread) { false }
    internal fun off(context: Context, session: Shared.Session) { try { forIts(context, session) { BackupNotices.clear(context) } } catch (_: StoreUnread) {} }
    /* `due`: when it is to be said, by which the job knows whether another took its place. Null where that couldn't be read. */
    private fun remind(context: Context, key: String, due: Long?, policy: ExistingWorkPolicy, now: Long = Reservations.now()) {
        WorkManager.getInstance(context).enqueueUniqueWork("$WEEK:$key", policy, OneTimeWorkRequestBuilder<PhotoBackupWeek>()
            .setInitialDelay(if (due == null) 0 else (due - now).coerceIn(0, WEEK_MS), TimeUnit.MILLISECONDS).addTag(TAG).addTag(sessionTag(key))
            .setInputData(if (due == null) workDataOf(SESSION to key) else workDataOf(SESSION to key, DUE to due)).build())
    }
    /*
     * `body` while this very session is the one signed in, under the lock its leaving is under: what comes after that is for nobody,
     * or for the next account. Throws `StoreUnread` where who is signed in can't be told just now.
     */
    private fun <T> forIts(context: Context, session: Shared.Session, body: () -> T): T? =
        Reservations.whileAccount(session.generation) { if (Shared.sessionForSure(context)?.let(FamilyWalkWork::sessionKey) == FamilyWalkWork.sessionKey(session)) body() else null }
    /*
     * A week is over, by the job that is for `due`: said once, and not again at every start of the app. Where a pass got to its end
     * meanwhile another day is kept, and a job that was running already has nothing to say or to take down. It only sees to it that
     * there is one for that day: the app may have died between the two, or the day couldn't be read before.
     */
    internal fun week(context: Context, session: Shared.Session, due: Long?) {
        forIts(context, session) {
            val kept = Shared.photoWeek(context, session.userId) ?: return@forIts
            val key = FamilyWalkWork.sessionKey(session)
            if (kept == due) {
                if (!Shared.writePhotoWeek(context, session.userId, null)) throw StoreUnread()
                BackupNotices.week(context)
            } else if (WorkManager.getInstance(context).getWorkInfosForUniqueWork("$WEEK:$key").get().none { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }) {
                remind(context, key, kept, ExistingWorkPolicy.APPEND_OR_REPLACE)
            }
        }
    }

    private fun network(choice: BackupChoice) = if (choice.mobileData) NetworkType.CONNECTED else NetworkType.UNMETERED
    private fun enqueue(context: Context, session: Shared.Session, asked: Boolean, policy: ExistingWorkPolicy, network: NetworkType) {
        val key = FamilyWalkWork.sessionKey(session)
        WorkManager.getInstance(context).enqueueUniqueWork("$ONCE:$key", policy, OneTimeWorkRequestBuilder<PhotoBackupWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(network).build()).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
            .addTag(TAG).addTag(sessionTag(key)).setInputData(workDataOf(SESSION to key, ASKED to asked)).build())
    }

    /*
     * One pass: every picked folder to every folder in HushOS this phone backs up to. `vaultFor` makes a job's vault, for a
     * family's folder one of its own (`jobVault`). RETRY for what may be over soon; what the phone waits for (Wi-Fi, power, an
     * answer of the person's) the next pass finds by itself.
     */
    internal fun run(
        context: Context, phone: (choice: () -> BackupChoice?) -> BackupPhone,
        vaultFor: (family: Boolean) -> Vault? = { jobVault(context, it) },
        checkStop: () -> Unit = {},
    ): Outcome {
        val user = try { Shared.sessionForSure(context)?.userId ?: return Outcome.DONE } catch (_: StoreUnread) { return Outcome.RETRY }
        val choice = { Shared.photoBackup(context, user) }
        fun off() = choice()?.folders.isNullOrEmpty()
        return try {
            if (off()) letGo(vaultFor(true) ?: return nobody(context, user), checkStop, ::off) else try { pass(context, user, choice, phone, vaultFor, checkStop) } finally {
                // Turned off meanwhile, when there may have been nothing yet to let go of.
                if (runCatching(::off).getOrDefault(false)) follow(context)
            }
        } catch (_: StoreUnread) { Outcome.RETRY } catch (_: SQLiteException) { Outcome.RETRY } catch (_: NotAuthenticated) { ended(context) } catch (_: SessionEnded) {
            // The app is locked (`AppLocked`), or the session over. What waits stays, and the unlock begins again (`goOn`).
            ended(context)
        }
    }

    /* There was no vault. Over where `user` left; else it couldn't be opened just now. */
    private fun nobody(context: Context, user: String) = if (Shared.sessionForSure(context)?.userId.equals(user, ignoreCase = true)) Outcome.RETRY else Outcome.DONE

    /* The drive says that its session is over, which it also says while nobody can tell who is signed in. */
    private fun ended(context: Context) = try { Shared.sessionForSure(context); Outcome.DONE } catch (_: StoreUnread) { Outcome.RETRY }

    private fun pass(
        context: Context, user: String, choice: () -> BackupChoice?, phone: (choice: () -> BackupChoice?) -> BackupPhone,
        vaultFor: (family: Boolean) -> Vault?, checkStop: () -> Unit,
    ): Outcome {
        // Whether the word on mobile data couldn't be read as the phone was asked: that is nothing to wait for Wi-Fi for.
        var unread = false
        val said = { try { choice() } catch (error: ChoiceUnread) { unread = true; throw error } }
        fun held(): Boolean {
            unread = false
            return (phone(said).run { backupHeld(now(), mobileData) } != null).also { if (it && unread) throw ChoiceUnread() }
        }
        // Before anything is asked of the server: a job's vault brings the whole tree up to date.
        if (held()) return Outcome.DONE
        val own = vaultFor(false) ?: return nobody(context, user)
        val list = PhotoList(context, own.mirror, user)
        // Before the choice: more may be backed up by the end of this pass.
        val anew = list.anew()
        // Turned off meanwhile: `run` sees to that.
        val picked = choice() ?: return Outcome.DONE
        fun library(folder: Uri, its: BackupChoice) = PickedFolder(context.contentResolver, folder, list::keyed, its.turns[folder], its.besides(folder))
        var seen = picked
        // One taken off the list, or backup turned off: what waits of it may not become a file, so this pass is over.
        // Where it can't be read, neither: the next pass goes on with what waits.
        fun standing(): BackupChoice = try { choice() } catch (_: ChoiceUnread) { null }?.takeIf { it.keeps(seen) } ?: throw JobStopped()
        fun check() {
            checkStop()
            // Also while an editor keeps the keys behind the lock screen, when the drive that is open here would go on.
            AppLock.requireOpen(context)
            standing()
        }
        // By the choice as it is once no run goes on: another pass, which knew of more folders, may have left photos of one that
        // was taken off since.
        fun settle() {
            checkStop()
            // One look for both, or a folder taken off between two would go on.
            seen = standing()
            val here = seen.folders.map { library(it, seen) }
            list.onlyFrom(here.mapTo(HashSet()) { it.picking }, here.mapTo(HashSet()) { it.source })
            own.dropLeft(::check)
        }
        var again = false
        var waits = false
        var places = emptyList<BackupPlace>()
        try {
            // Here, and not left to a run: the folder in HushOS they were for may open no more.
            BackupRun.alone(::settle) ?: return Outcome.RETRY
            // Twice at once where it was changed meanwhile; then it is for the next pass, as ever.
            for (attempt in 0..2) {
                // Read before the record, and compared after, with no run beside it: one reads what was left out as it goes.
                val was = list.goesTo()
                places = own.backup.places(noting = false)
                // Of several nobody could say which one was moved; this app chooses one.
                val place = places.singleOrNull() ?: break
                if (BackupRun.alone { list.follows(PhotoTarget(place.space, place.folder, open = false), was) } ?: return Outcome.RETRY) break
                if (attempt == 2) return Outcome.DONE
            }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            return if (endsBackup(error)) ended(context) else Outcome.RETRY
        }
        if (places.isEmpty()) return letGo(own, checkStop) { own.backup.places().isEmpty() }
        // Every folder's new photos go before any folder's large videos and before anything is compared, which may take days: a
        // round for those alone, and then one for the rest. Not where there is only one: a run keeps to that order by itself.
        // Each round begins after the folder that was taken up last in one of its kind, or one that takes all the time a job has would have every
        // turn. After a pass that was stopped among the new ones, the next goes on without a round of theirs: what that finds
        // only once a file is read from HushOS would be read anew on the phone each time.
        val pairs = places.flatMap { place -> picked.folders.map { place to library(it, picked) } }
        fun turn(of: Pair<BackupPlace, PickedFolder>) = "${of.first.space} ${of.first.folder} ${of.second.source}".lowercase()
        val over = HashSet<PickedFolder>()
        var onlyNew = pairs.size > 1 && !list.amongNew()
        fun round(): List<Pair<BackupPlace, PickedFolder>> {
            val last = list.begun(onlyNew)
            val next = pairs.indexOfFirst { turn(it) == last } + 1
            return pairs.drop(next) + pairs.take(next)
        }
        var all = round()
        var at = 0
        while (at < all.size) {
            val (place, from) = all[at++]
            val target = PhotoTarget(place.space, place.folder, open = false)
            val watch = BackupWatch(list, target, from)
            if (from !in over) try {
                check()
                // Asked anew, for the last folder may have ended with it: a family's is brought up to date as it is opened.
                if (held()) { waits = true; break }
                if (pairs.size > 1) list.begins(turn(place to from), onlyNew)
                val vault = vaultOf(place, own, list, vaultFor)
                if (vault == null) {
                    over += from
                    watch.ended(BackupEnds.Stopped(BackupStop.FOLDER_GONE))
                } else {
                    val others = if (onlyNew) null else seldom { pairs.any { (_, it) -> it !== from && it !in over && it.changed() } }
                    unread = false
                    // Null: another one goes on still, perhaps the one this took the place of.
                    val ran = BackupRun(vault, from, place, phone(said)).run({
                        watch.lists()
                        val all = from.photos(::check)
                        // Nothing is asked about one the person left out, nor is it one its app only fetches anew.
                        list.wanted(target, all, standing().videos).also { its -> list.notAsked(target, all.map { it.photo } - its.mapTo(HashSet()) { it.photo }); watch.listed(its) }
                    }, seldom { from.changed() }, watch::told,
                        { check(); if (others?.invoke() == true) throw NewElsewhere() }, ::settle, onlyNew, { standing().videos }) ?: return Outcome.RETRY
                    if (ran.ends is BackupEnds.Held && unread) throw ChoiceUnread()
                    if (!onlyNew || ran.ends != BackupEnds.Through) watch.ended(ran.ends)
                    if (ran.ends != BackupEnds.Through) over += from
                    (ran.ends as? BackupEnds.Asks)?.question?.let { ask(context, own.api.session, list, it) }
                    if (ran.ends == BackupEnds.Unchecked || (ran.ends as? BackupEnds.Stopped)?.why == BackupStop.LATER) again = true
                }
            } catch (_: NewElsewhere) {
                onlyNew = true
                all = round()
                at = 0
            } catch (error: Exception) {
                error.rethrowIfCancelled()
                // The session is over, or this app too old.
                if (endsBackup(error)) return ended(context)
                over += from
                // Out of the family, or the folder is gone: the next hour asks again, and nothing before it.
                val gone = FamilyUploads.removed(error) || FamilyUploads.folderGone(error)
                watch.ended(BackupEnds.Stopped(if (!gone) BackupStop.LATER else if (error is ApiError && error.code == "trashed") BackupStop.TRASH else BackupStop.FOLDER_GONE))
                if (!gone) again = true
            }
            if (at == all.size && onlyNew) { onlyNew = false; all = round(); at = 0 }
        }
        list.newRoundOver()
        if (list.anew() != anew) return Outcome.RETRY
        if (!waits && over.isEmpty()) {
            list.notice(null)
            if (!wentThrough(context, own.api.session)) again = true
        }
        return if (again) Outcome.RETRY else Outcome.DONE
    }

    /* Each question once, until it was answered: nobody else would tell who doesn't open HushOS. */
    private fun ask(context: Context, session: Shared.Session, list: PhotoList, question: BackupQuestion) {
        val its = question.folders.map { "${it.place.space} ${it.place.folder} ${it.who.map(BackupOpener::who).sorted().joinToString(" ")}" }.sorted().joinToString("\n")
        if (list.noticed() != its && try { forIts(context, session) { BackupNotices.asks(context) } } catch (_: StoreUnread) { false } == true) list.notice(its)
    }

    /* New photos came to another picked folder: they go before what goes on in this one. It stops as a job that is stopped does. */
    private class NewElsewhere : CancellationException("New photos came to another folder.")

    /* How long nobody looks whether new photos came. */
    @Volatile internal var betweenLooks = 10_000_000_000L
    private fun seldom(look: () -> Boolean): () -> Boolean {
        var last = System.nanoTime()
        return { System.nanoTime().let { now -> if (now - last < betweenLooks) false else { last = now; look() } } }
    }

    /* Nothing is backed up any more: the server hears of what was on its way, so that it keeps no room for it. */
    private fun letGo(vault: Vault, checkStop: () -> Unit, off: () -> Boolean): Outcome {
        return try {
            // No run beside it, and asked again: turned on meanwhile, what waits by now may be of the new choice.
            BackupRun.alone {
                if (!off()) return@alone Outcome.RETRY
                val list = PhotoList(vault.context, vault.mirror, vault.api.session.userId)
                list.onlyFrom(emptySet())
                vault.dropLeft(checkStop)
                val unheard = vault.dropUnheard(checkStop)
                // The record still names this phone where it couldn't be reached as backup was turned off.
                val told = !list.owes() || leaveRecord(vault, list, off)
                // What the server may still hold for it is asked about again: no hourly look comes any more.
                if (told && unheard == true && vault.leftBackups().isEmpty()) Outcome.DONE else Outcome.RETRY
            } ?: Outcome.RETRY
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (endsBackup(error)) ended(vault.context) else Outcome.RETRY
        }
    }

    /* Takes this phone out of the backup record, if backup is still off by the time that is written. False where the server hasn't said yes to it. */
    internal fun leaveRecord(vault: Vault, list: PhotoList, off: () -> Boolean): Boolean =
        vault.backup.choose(Auth.deviceName(vault.context), then = { list.owes(false) }) { if (off()) emptyList() else it } == BackupSaved.Saved

    /* Asks until one question goes unanswered (`BackupRun.letGo`): the others are on the record of uploads to let go of. */
    private fun Vault.dropLeft(check: () -> Unit) {
        var silent = false
        for (one in leftBackups()) { check(); silent = !dropBackup(one, ask = !silent) }
    }

    /* Null where the family isn't known to this phone any more. No vault just now, or its session ended: the next pass, if there is one, asks again. */
    internal fun vaultOf(place: BackupPlace, own: Vault, list: PhotoList, vaultFor: (family: Boolean) -> Vault?): Vault? {
        if (place.space.equals(own.workspaceId, ignoreCase = true)) return own
        val group = list.family(place.space) ?: own.familyOf(place.space) ?: return null
        return (vaultFor(true) ?: throw StoreUnread()).also { FamilyUploads.open(it, group, place.space, place.folder) }
    }
}

class PhotoBackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        // A job of a session that ended, before or while it goes on, does nothing for the one signed in now.
        val mine = inputData.getString(PhotoBackup.SESSION) ?: return@withContext Result.success()
        // Null where that can't be told just now: nothing is sent then, and nothing cancelled.
        fun stands() = try { Shared.sessionForSure(applicationContext)?.let(FamilyWalkWork::sessionKey) == mine } catch (_: StoreUnread) { null }
        when (stands()) {
            false -> return@withContext Result.success().also { PhotoBackup.over(applicationContext, mine) }
            null -> return@withContext Result.retry()
            true -> {}
        }
        try {
            val done = PhotoBackup.run(applicationContext, { ThisPhone(applicationContext, inputData.getBoolean(PhotoBackup.ASKED, false), it) },
                { family -> jobVault(applicationContext, family) { FamilyWalkWork.sessionKey(it) == mine } }) { if (isStopped || stands() != true) throw JobStopped() }
            if (done == PhotoBackup.Outcome.RETRY) Result.retry() else Result.success()
        } catch (_: JobStopped) {
            // Still its session's: the choice changed, and the next goes by the new one.
            if (isStopped || stands() != false) Result.retry() else Result.success()
        }
    }
}

/* A week without a pass that got to its end. */
class PhotoBackupWeek(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val session = Shared.sessionForSure(applicationContext) ?: return@withContext Result.success()
            if (FamilyWalkWork.sessionKey(session) == inputData.getString(PhotoBackup.SESSION) && Shared.photoBackup(applicationContext, session.userId) != null) PhotoBackup.week(applicationContext, session, inputData.getLong(PhotoBackup.DUE, 0).takeIf { it != 0L })
            Result.success()
        } catch (_: StoreUnread) { Result.retry() }
    }
}
