package com.hushos.app.data.photos

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.PowerManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.hushos.app.data.FamilyWalkWork
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.jobVault
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.dropBackup
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.leftBackups
import com.hushos.core.BackupNow
import com.hushos.core.BackupPlace
import com.hushos.core.BackupStop
import com.hushos.core.backupHeld
import java.time.LocalTime
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/*
 * What the person chose for this phone alone as they turned photo backup on: the picked folders, as Android names them, and
 * whether it may use mobile data. Where the photos go is in the backup record (`Backup.places`). A folder's name is in it, so
 * it lies where the session does, under the Keystore's key, and goes with the account (`Shared.photoBackup`).
 */
data class BackupChoice(val folders: List<Uri>, val mobileData: Boolean) {
    fun record(): JSONObject = JSONObject().put("folders", JSONArray(folders.map(Uri::toString))).put("mobileData", mobileData)

    companion object {
        fun from(record: JSONObject) = BackupChoice(record.getJSONArray("folders").let { all -> List(all.length()) { Uri.parse(all.getString(it)) } }, record.getBoolean("mobileData"))
    }
}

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
    override val mobileData get() = choice()?.mobileData == true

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
    internal const val SESSION = "session"
    internal const val ASKED = "asked"

    enum class Outcome { DONE, RETRY }

    /* After the choice changed, and as the app starts. */
    fun follow(context: Context) {
        val session = Shared.session(context) ?: return
        val work = WorkManager.getInstance(context)
        val choice = Shared.photoBackup(context, session.userId)
        if (choice == null || choice.folders.isEmpty()) {
            work.cancelAllWorkByTag(TAG)
            // What is partly there holds room at the server until it is let go of.
            if (PhotoList.anyWaiting(context)) enqueue(context, session, asked = false, ExistingWorkPolicy.REPLACE, NetworkType.CONNECTED)
            return
        }
        val conditions = Constraints.Builder().setRequiredNetworkType(network(choice)).setRequiresBatteryNotLow(true).build()
        work.enqueueUniquePeriodicWork(HOURLY, ExistingPeriodicWorkPolicy.UPDATE, PeriodicWorkRequestBuilder<PhotoBackupWorker>(1, TimeUnit.HOURS)
            .setConstraints(conditions).addTag(TAG).setInputData(workDataOf(SESSION to FamilyWalkWork.sessionKey(session))).build())
    }

    /* Now. `asked`: by the person, so a low battery doesn't hold it up, and it takes the place of one that wasn't. */
    fun once(context: Context, asked: Boolean) {
        val session = Shared.session(context) ?: return
        val choice = Shared.photoBackup(context, session.userId)?.takeIf { it.folders.isNotEmpty() } ?: return
        enqueue(context, session, asked, if (asked) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, network(choice))
    }

    private fun network(choice: BackupChoice) = if (choice.mobileData) NetworkType.CONNECTED else NetworkType.UNMETERED
    private fun enqueue(context: Context, session: Shared.Session, asked: Boolean, policy: ExistingWorkPolicy, network: NetworkType) {
        val key = FamilyWalkWork.sessionKey(session)
        // By its session: the one of an earlier session, which does nothing any more, would be kept in the place of this one.
        WorkManager.getInstance(context).enqueueUniqueWork("$ONCE:$key", policy, OneTimeWorkRequestBuilder<PhotoBackupWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(network).build()).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
            .addTag(TAG).setInputData(workDataOf(SESSION to key, ASKED to asked)).build())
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
        val user = Shared.session(context)?.userId ?: return Outcome.DONE
        val choice = { Shared.photoBackup(context, user) }
        if (choice()?.folders.isNullOrEmpty()) return letGo(vaultFor(true))
        return try { pass(context, user, choice, phone, vaultFor, checkStop) } finally {
            // Turned off meanwhile, when there may have been nothing yet to let go of.
            if (choice()?.folders.isNullOrEmpty()) follow(context)
        }
    }

    private fun pass(
        context: Context, user: String, choice: () -> BackupChoice?, phone: (choice: () -> BackupChoice?) -> BackupPhone,
        vaultFor: (family: Boolean) -> Vault?, checkStop: () -> Unit,
    ): Outcome {
        fun held() = phone(choice).run { backupHeld(now(), mobileData) } != null
        // Before anything is asked of the server: a job's vault brings the whole tree up to date.
        if (held()) return Outcome.DONE
        val own = vaultFor(false) ?: return Outcome.DONE
        val list = PhotoList(context, own.mirror, user)
        list.onlyFrom(choice()?.folders.orEmpty().mapTo(HashSet()) { PickedFolder(context.contentResolver, it, list::keyed).source })
        var again = false
        val places = try { own.backup.places() } catch (error: Exception) {
            error.rethrowIfCancelled()
            return if (endsBackup(error)) Outcome.DONE else Outcome.RETRY
        }
        if (places.isEmpty()) return letGo(own)
        everywhere@ for (place in places) for (folder in choice()?.folders.orEmpty()) {
            checkStop()
            // Asked anew, for the last folder may have ended with it: a family's is brought up to date as it is opened.
            if (held()) break@everywhere
            try {
                val vault = vaultOf(place, own, list, vaultFor) ?: continue
                val from = PickedFolder(context.contentResolver, folder, list::keyed)
                val ran = BackupRun(vault, from, place, phone(choice)).run({ from.photos(checkStop) }, check = {
                    checkStop()
                    // Taken off the list, or backup turned off.
                    if (choice()?.folders?.contains(folder) != true) throw JobStopped()
                }) ?: return Outcome.RETRY // Another one goes on still, perhaps the one this took the place of.
                when (val ends = ran.ends) {
                    is BackupEnds.Stopped -> if (ends.why == BackupStop.LATER) again = true
                    BackupEnds.Unchecked -> again = true
                    else -> Unit
                }
            } catch (error: Exception) {
                error.rethrowIfCancelled()
                // The session is over, or this app too old.
                if (endsBackup(error)) return Outcome.DONE
                // Out of the family, or the folder is gone: the next hour asks again, and nothing before it.
                if (!FamilyUploads.removed(error) && !FamilyUploads.folderGone(error)) again = true
            }
        }
        return if (again) Outcome.RETRY else Outcome.DONE
    }

    /* Nothing is backed up any more: the server hears of what was on its way, so that it keeps no room for it. */
    private fun letGo(vault: Vault?): Outcome {
        if (vault == null) return Outcome.DONE
        try {
            PhotoList(vault.context, vault.mirror, vault.api.session.userId).onlyFrom(emptySet())
            vault.leftBackups().forEach { vault.dropBackup(it) }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (!endsBackup(error)) return Outcome.RETRY
        }
        return Outcome.DONE
    }

    /* Null where the family isn't known to this phone any more. */
    private fun vaultOf(place: BackupPlace, own: Vault, list: PhotoList, vaultFor: (family: Boolean) -> Vault?): Vault? {
        if (place.space.equals(own.workspaceId, ignoreCase = true)) return own
        val group = list.family(place.space) ?: own.familyOf(place.space) ?: return null
        return vaultFor(true)?.also { FamilyUploads.open(it, group, place.space, place.folder) }
    }
}

class PhotoBackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        // A job of a session that ended, before or while it goes on, does nothing for the one signed in now.
        val mine = inputData.getString(PhotoBackup.SESSION) ?: return@withContext Result.success()
        fun stands() = Shared.session(applicationContext)?.let(FamilyWalkWork::sessionKey) == mine
        if (!stands()) return@withContext Result.success()
        try {
            val done = PhotoBackup.run(applicationContext, { ThisPhone(applicationContext, inputData.getBoolean(PhotoBackup.ASKED, false), it) },
                { family -> jobVault(applicationContext, family)?.takeIf { FamilyWalkWork.sessionKey(it.api.session) == mine } }) { if (isStopped || !stands()) throw JobStopped() }
            if (done == PhotoBackup.Outcome.RETRY) Result.retry() else Result.success()
        } catch (_: JobStopped) {
            if (isStopped) Result.retry() else Result.success()
        }
    }
}
