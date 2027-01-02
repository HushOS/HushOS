package com.hushos.app.data.photos

import android.content.Intent
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.NetworkInfo
import android.os.BatteryManager
import android.os.PowerManager
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import androidx.work.workDataOf
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.FamilyWalkWork
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.account.LockName
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.freshMirror
import com.hushos.app.data.jobVault
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.LargeSent
import com.hushos.app.data.vault.Vault
import com.hushos.core.BackupPlace
import com.hushos.core.BackupHold
import com.hushos.core.BackupNow
import com.hushos.core.BackupStop
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoSent
import com.hushos.core.randomBytes
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import android.app.NotificationManager
import com.hushos.app.ui.photos.BackupMark
import com.hushos.app.ui.photos.BackupReason
import com.hushos.app.ui.photos.BackupWords
import com.hushos.app.ui.photos.backupStatus
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities
import org.robolectric.shadows.ShadowNetworkInfo

/* Photo backup's job (PhotoBackup.kt) and what it knows of the phone. What a run does is held in BackupRunTest. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhotoBackupTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val camera = server.folder(server.root, "Camera")
    private lateinit var storage: PickedFolderTest.Storage
    private lateinit var vault: Vault
    private val tree = DocumentsContract.buildTreeDocumentUri("photos.test", FOLDER)
    private var record: Pair<Int, String>? = null
    private var puts = 0
    private var onPut: () -> Unit = {}

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "photo-backup-test")
        Shared.clearPhotos(app)
        freshMirror()
        Resumable.pause = {}
        storage = Robolectric.buildContentProvider(PickedFolderTest.Storage::class.java).create("photos.test").get()
        storage.entries[FOLDER] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        server.extraRoutes = { method, path, _, body ->
            when {
                path.takeLast(2) == listOf("documents", "backup") -> {
                    if (method != "GET") record = (record?.first ?: 0) + 1 to body.getString("envelope")
                    200 to JSONObject().put("document", record?.let { JSONObject().put("kind", "backup").put("version", it.first).put("envelope", it.second).put("updatedAt", "") } ?: JSONObject.NULL)
                }
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] in listOf("shares", "links") -> 200 to JSONObject().put(path[3], JSONArray())
                path.takeLast(2) == listOf("copies", "check") -> 200 to JSONObject().put("results", JSONArray(body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getJSONObject) }
                    .map { JSONObject().put("id", it.getString("id")).put("state", "there").put("placed", true) }))
                else -> null
            }
        }
        server.storeStatus = { method, _ -> if (method == "PUT") { puts++; onPut() }; null }
        Shared.writeDeviceIdentity(app, Shared.DeviceIdentity(server.userId, "hash", "11111111-0000-4000-8000-000000000001", ByteArray(32)))
        vault = Vault(app, DriveApi(Shared.session(app)!!))
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(BackupPlace(server.workspace, camera)) })
        choose(true)
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        Reservations.now = System::currentTimeMillis
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun choose(mobileData: Boolean) = assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree), mobileData)))
    private fun take(name: String, day: Long) {
        storage.entries["$FOLDER/$name.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "photo $name", "photo $name".length.toLong(), day)
    }
    private fun pass(vaultFor: (Boolean) -> Vault? = { Vault(app, vault.api) }, checkStop: () -> Unit = {}) = PhotoBackup.run(app, { ThisPhone(app, choice = it) }, vaultFor, checkStop)
    private fun jobs() = WorkManager.getInstance(app).getWorkInfosByTag(PhotoBackup.TAG).get().filterNot { it.state.isFinished || PhotoBackupWeek::class.java.name in it.tags }
    private fun week() = WorkManager.getInstance(app).getWorkInfosByTag(PhotoBackupWeek::class.java.name).get().singleOrNull { !it.state.isFinished }
    /* The week's job that is for `due`, as Android runs it. */
    private suspend fun weekOver(due: Long?) = TestListenableWorkerBuilder<PhotoBackupWeek>(app).setInputData(FamilyWalkWork.sessionKey(Shared.session(app)!!).let { if (due == null) workDataOf(PhotoBackup.SESSION to it) else workDataOf(PhotoBackup.SESSION to it, PhotoBackup.DUE to due) }).build().doWork()
    private fun job() = TestListenableWorkerBuilder<PhotoBackupWorker>(app).setInputData(workDataOf(PhotoBackup.SESSION to FamilyWalkWork.sessionKey(Shared.session(app)!!))).build()
    private fun there() = Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }.toSet()

    /*
     * All are there, and the next look ends early. Fails if the screen says anything less than before, if one that needs the person
     * is hidden behind it, or if a photo nobody looked at yet is called backed up though the phone knows better.
     */
    @Test
    fun aLookThatEndsEarlyTakesNothingBack() {
        val target = PhotoTarget(server.workspace, camera, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        fun says() = list.found(target, listOf("src"))!!.says()
        val marks = HashMap<String, String>()
        list.follow("")
        fun watch() = BackupWatch(list, target, "src", { marks[it.photo.id] ?: "1" })
        fun photo(id: String) = PickedPhoto(PhotoRef(id), "$id.jpg", "image/jpeg", 10, 1)
        fun sent(id: String, hidden: Boolean = false, mark: String? = "1", lost: PhotoLoss? = null) =
            list.change(target, PhotoRef(id), "") { ListedPhoto(PhotoSent(mark, "print $id", false, hidden, lost, emptyList()), Copy(id, "v"), 0, false) }
        val all = listOf("1", "2", "3").map(::photo)
        all.forEach { sent(it.photo.id) }
        watch().run { listed(all); told(mapOf(PhotoRef("1") to BackupStands.IN_HUSHOS)); assertTrue("two nobody looked at", says() is BackupSays.Going); ended(BackupEnds.Through) }
        val done = says()
        assertTrue("$done", done is BackupSays.Done)
        assertEquals("not of another no run has got to", BackupSays.Going(3, 3), list.found(target, listOf("src", "other"))!!.says())
        for (end in listOf(BackupEnds.Held(BackupHold.OFFLINE), BackupEnds.Stopped(BackupStop.LATER))) {
            watch().ended(end)
            assertEquals("before anything was listed", done, says())
            watch().run { listed(all); assertEquals(done, says()); told(mapOf(PhotoRef("1") to BackupStands.IN_HUSHOS)); ended(end) }
            assertEquals(done, says())
        }
        watch().ended(BackupEnds.Stopped(BackupStop.TRASH))
        assertEquals(BackupSays.Stuck(BackupEnd.TRASH), says())
        assertEquals("with what the last one found", 3, list.found(target, listOf("src"))!!.seen.photos)
        // What the phone knows of the others counts before they are looked at.
        sent("1", hidden = true)
        sent("2", lost = PhotoLoss.MISSING)
        list.mayBeThere(target, "src", listOf(AskedPhoto(PhotoRef("3"), "new print"), AskedPhoto(PhotoRef("4"), "print")), emptyList())
        list.anyway(target, listOf(AskedPhoto(PhotoRef("4"), "print")))
        list.mayBeThere(target, "off", listOf(AskedPhoto(PhotoRef("9"), "print")), emptyList())
        watch().listed(all + photo("4") + photo("5"))
        assertEquals(mapOf(BackupStands.HIDDEN to 1, BackupStands.WAITS to 3, BackupStands.MAY_BE_THERE to 1), list.found(target, listOf("src"))!!.seen.counts)
        assertEquals("not of a folder that isn't asked about", listOf("3"), list.found(target, listOf("src"))!!.asked.map { it.photo.id })
        // The phone has another picture in its place, which can't go: not what HushOS lost.
        sent("1", lost = PhotoLoss.LOST_THERE)
        val stay = mapOf(PhotoRef("1") to BackupStands.TOO_LARGE, PhotoRef("2") to BackupStands.TOO_LARGE)
        fun lost() = list.found(target, listOf("src"))!!.seen.lost
        watch().run {
            listed(all)
            assertEquals(mapOf(PhotoLoss.LOST_THERE to 1, PhotoLoss.MISSING to 1), lost())
            told(stay)
            assertEquals("edited while the run went on", emptyMap<PhotoLoss, Int>(), lost())
        }
        marks["2"] = "another"
        watch().listed(all)
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), lost())
        // A look that can't tell takes the mark off the row, and answers as before.
        marks.clear()
        watch().run {
            listed(all)
            assertEquals(mapOf(PhotoLoss.LOST_THERE to 1, PhotoLoss.MISSING to 1), lost())
            sent("2", mark = null, lost = PhotoLoss.MISSING)
            told(mapOf(PhotoRef("2") to BackupStands.WAITS))
            assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), lost())
        }
        marks["2"] = "another"
        // One that is found lost only now, and is as it was read.
        sent("1")
        watch().run { listed(all); sent("1", lost = PhotoLoss.LOST_THERE); ended(BackupEnds.Through) }
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), lost())
        // Nobody can say whether it is still here, and it isn't called backed up either.
        sent("1")
        sent("2")
        val two = all.take(2)
        watch().run { listed(two); told(two.associate { it.photo to BackupStands.IN_HUSHOS }); ended(BackupEnds.Through) }
        sent("2", lost = PhotoLoss.LOST_THERE)
        watch().run { listed(two); ended(BackupEnds.Held(BackupHold.OFFLINE)) }
        assertEquals(1 to emptyMap<PhotoLoss, Int>(), list.found(target, listOf("src"))!!.seen.let { it.unsound to it.lost })
        sent("2", lost = PhotoLoss.MISSING)
        sent("1", lost = PhotoLoss.LOST_THERE)
        watch().run { listed(all); told(stay) }
        // One the person said yes to is left out for now, while its app fetches it anew, and so is one she wasn't asked about yet.
        list.mayBeThere(target, "partly", listOf(AskedPhoto(PhotoRef("6"), "print"), AskedPhoto(PhotoRef("10"), "print")), emptyList())
        list.anyway(target, listOf(AskedPhoto(PhotoRef("6"), "print")))
        BackupWatch(list, target, "partly", { "1" }, { listOf(PhotoRef("6")) }).run {
            listed(listOf(photo("3"), photo("6")))
            listed(listOf(photo("3")))
            assertEquals("a run cut off here", 2, list.found(target, listOf("partly"))!!.seen.photos)
            told(mapOf(PhotoRef("3") to BackupStands.IN_HUSHOS, PhotoRef("6") to null))
            ended(BackupEnds.Through)
        }
        assertEquals(mapOf(BackupStands.IN_HUSHOS to 1, BackupStands.WAITS to 1), list.found(target, listOf("partly"))!!.seen.counts)
        // So is one that was there as backup was turned on and has to be compared: that isn't all.
        list.keepOlder(target, listOf(PhotoRef("7"), PhotoRef("11")), off = false)
        BackupWatch(list, target, "older", { "1" }, { listOf(PhotoRef("7")) }).run { listed(listOf(photo("3"))); told(mapOf(PhotoRef("3") to BackupStands.IN_HUSHOS)); ended(BackupEnds.Through) }
        assertEquals(BackupSays.Checking(1, 2), list.found(target, listOf("older"))!!.seen.says(0))
        list.notOlder(target, listOf(PhotoRef("7"), PhotoRef("11")))
        // A large video of another folder is on its way.
        list.wait(BackupSent("mine", server.workspace, camera, Copy("n", "v"), emptyList(), null, "sealed", source = "src", large = LargeSent("parts", PhotoRef("5"), "", null, false, 1, "src")))
        assertNull(list.found(target, listOf("partly"))!!.large)
        assertEquals(1, list.found(target, listOf("src", "partly"))!!.large!!.videos)
        // What they are is known by the words for it, over all the folders.
        val clip = PickedPhoto(PhotoRef("7"), "7.mp4", "video/mp4", 10, 1)
        BackupWatch(list, target, "clips", { null }).run { listed(listOf(clip, photo("8"))); told(mapOf(clip.photo to BackupStands.TOO_LARGE, PhotoRef("8") to BackupStands.NO_ROOM)) }
        list.found(target, listOf("src", "clips"))!!.seen.let {
            assertEquals(3 to mapOf(BackupStands.TOO_LARGE to 1), it.of(BackupStands.TOO_LARGE) to it.videos)
        }
        assertEquals("one no run has got to", false, list.found(target, listOf("src", "other"))!!.seen.whole)
        assertNull("none at all", list.found(target, listOf("other")))
    }

    /*
     * The person said yes to a photo that may be there already. One look can tell that it isn't, and the next can't tell again.
     * Fails if that asks a second time, or if the yes holds for what was made of the photo since.
     */
    @Test
    fun aYesOutlivesALook() {
        val target = PhotoTarget(server.workspace, camera, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        fun print(its: String) = listOf(AskedPhoto(PhotoRef("4"), its))
        fun goes(its: String) = list.mayBeThere(target, "src", print(its), emptyList()).isNotEmpty()
        assertFalse(goes("print"))
        list.anyway(target, print("print"))
        list.mayBeThere(target, "src", emptyList(), print("print"))
        assertTrue(goes("print"))
        list.mayBeThere(target, "src", emptyList(), print("edited"))
        assertFalse(goes("print"))
    }

    /*
     * A folder picked inside another one is read by itself, whatever ids its app gives. Taken off the list it stays out of
     * the outer one, until it is picked again or the outer one anew.
     */
    @Test
    fun aFolderInsideAnotherCountsOnce() {
        val trip = DocumentsContract.buildTreeDocumentUri("photos.test", "42")
        storage.entries["42"] = PickedFolderTest.Storage.Entry(FOLDER, Document.MIME_TYPE_DIR, "", null, 1)
        storage.entries["trip.jpg"] = PickedFolderTest.Storage.Entry("42", "image/jpeg", "of the trip", 11, 2)
        take("one", 1)
        val list = PhotoList(app, vault.mirror, server.userId)
        fun photos(): Int {
            val its = Shared.photoBackup(app, server.userId)!!
            val from = its.folders.map { PickedFolder(app.contentResolver, it, list::keyed, its.turns[it], its.besides(it)).source }
            return list.found(PhotoTarget(server.workspace, camera, open = false), from)!!.seen.of(BackupStands.IN_HUSHOS)
        }
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(trip, tree), true)))
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(Triple(setOf("one.jpg", "trip.jpg"), 2, 2), Triple(there(), puts, photos()))
        fun change(to: (BackupChoice) -> BackupChoice) = assertTrue(Shared.writePhotoBackup(app, server.userId, to(Shared.photoBackup(app, server.userId)!!)))
        fun late(name: String, day: Long) { storage.entries["$name.jpg"] = PickedFolderTest.Storage.Entry("42", "image/jpeg", "of the trip, $name", 13L + name.length, day) }
        change { it.without(trip) }
        late("late", 3)
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(Triple(setOf("one.jpg", "trip.jpg"), 2, 1), Triple(there(), puts, photos()))
        assertEquals("in the record too", Shared.photoBackup(app, server.userId), BackupChoice.from(Shared.photoBackup(app, server.userId)!!.record()))
        change { it.with(trip) }
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(Triple(setOf("one.jpg", "trip.jpg", "late.jpg"), 3, 3), Triple(there(), puts, photos()))
        val other = DocumentsContract.buildTreeDocumentUri("photos.test", "other")
        assertEquals("picked again, and another in its place since", setOf("other"), BackupChoice(listOf(tree, trip), true).without(trip).with(trip).with(other, inPlaceOf = trip).besides(tree))
        change { it.without(trip).with(other).without(tree).with(tree) }
        late("later", 4)
        storage.entries["other"] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals("all that is in it was picked anew", setOf("one.jpg", "trip.jpg", "late.jpg", "later.jpg"), there())
    }

    /* Two passes over a picked folder. Fails if a photo is left out, or if the second pass, with a vault of its own, sends one again. */
    @Test
    fun aPassSendsWhatIsNewOnly() {
        take("one", 1)
        take("two", 2)
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(setOf("one.jpg", "two.jpg"), there())
        take("three", 3)
        val before = puts
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(1, puts - before)
        assertEquals(setOf("one.jpg", "two.jpg", "three.jpg"), there())
    }

    /*
     * The screen follows a pass, and is asked about it afterwards. Fails if it begins at nothing though all is there, if what is
     * still to come is left out, if a photo others deleted counts as backed up, or if it says when the last one landed by one
     * that was there already.
     */
    @Test
    fun whatAPassFoundIsKept() {
        val target = PhotoTarget(server.workspace, camera, open = false)
        fun list() = PhotoList(app, vault.mirror, server.userId)
        val from = PickedFolder(app.contentResolver, tree, list()::keyed)
        fun found() = list().found(target, listOf(from.source))
        assertNull(found())
        for (n in 1L..60L) take("photo $n", n)
        val steps = ArrayList<BackupSays>()
        onPut = { found()?.let { steps += it.says() } }
        pass()
        val done = found()!!.says() as BackupSays.Done
        assertEquals(60, done.photos)
        assertTrue("when the last one landed", System.currentTimeMillis() - done.last!! < 600_000)
        assertEquals(BackupSays.Going(0, 60), steps.first())
        assertTrue("$steps", steps.any { it is BackupSays.Going && it.done > 0 })
        BackupWatch(list(), target, from).listed(from.photos {})
        assertEquals("before any is looked at", done, found()!!.says())
        pass()
        assertEquals(done, found()!!.says())
        val ids = list().stood(target).keys.take(2)
        for (one in ids) list().change(target, one, PickedFolder.ERA) { it!!.copy(sent = it.sent.copy(lost = PhotoLoss.LOST_THERE)) }
        storage.entries.remove("$FOLDER/${from.photos {}.first { it.photo == ids[1] }.name}")
        pass()
        assertEquals(BackupSays.Partly(58, 59), found()!!.says())
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1) to mapOf(PhotoLoss.LOST_THERE to 2), found()!!.run { seen.lost to lost })
        assertEquals(done.last, found()!!.seen.last)
    }

    /*
     * A photo the person deleted for good in HushOS, and that is still on the phone, is said beside those that are backed up
     * and stays unsent, until it is gone from the phone too or was edited.
     */
    @Test
    fun whatThePersonDeletedIsSaidAndNotSent() {
        val target = PhotoTarget(server.workspace, camera, open = false)
        fun list() = PhotoList(app, vault.mirror, server.userId)
        val from = PickedFolder(app.contentResolver, tree, list()::keyed)
        fun card() = BackupWords.card(backupStatus(list().found(target, listOf(from.source))!!, "Summer") { "" }!!)
        for (one in 1L..3L) take("$one", one)
        pass()
        val before = puts
        val gone = from.photos {}.first { it.name == "1.jpg" }.photo
        list().change(target, gone, PickedFolder.ERA) { it!!.copy(sent = it.sent.copy(lost = PhotoLoss.DELETED)) }
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(before, puts)
        assertEquals(listOf("2 of 3 backed up", "1 deleted in HushOS", emptyList<BackupReason>()), card().run { listOf(title, line, reasons) })
        assertEquals("nothing is wrong", BackupMark.DONE, card().mark)
        storage.entries["$FOLDER/1.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "edited", 6, 9)
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals("Backed up" to before + 1, card().title to puts)
        list().change(target, gone, PickedFolder.ERA) { it!!.copy(sent = it.sent.copy(lost = PhotoLoss.DELETED)) }
        storage.entries.remove("$FOLDER/1.jpg")
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals("Backed up", card().title)
    }

    /*
     * "Backed up" is said by a run that listed the photos after the person last took in more, and by no other; the pass
     * looks again until one did.
     */
    @Test
    fun aRunThatBeganBeforeDoesntSpeakForWhatCameSince() {
        val target = PhotoTarget(server.workspace, camera, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        fun says() = list.found(target, listOf("src"))!!.says()
        val all = listOf(PickedPhoto(PhotoRef("1"), "1.jpg", "image/jpeg", 10, 1))
        fun run(meanwhile: () -> Unit = {}) = BackupWatch(list, target, "src", { "1" }).run {
            lists(); listed(all); meanwhile(); told(mapOf(PhotoRef("1") to BackupStands.IN_HUSHOS)); ended(BackupEnds.Through)
        }
        run()
        assertTrue(says() is BackupSays.Done)
        run(list::looksAnew)
        assertEquals(BackupSays.Going(1, 1), says())
        run()
        assertTrue(says() is BackupSays.Done)
        list.looksAnew()
        assertEquals("before any run", BackupSays.Going(1, 1), says())
        take("one", 1)
        onPut = list::looksAnew
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
        onPut = {}
        assertEquals(PhotoBackup.Outcome.DONE, pass())
    }

    /*
     * The same account signs in again, which ends its old session's jobs. Fails if the week that was running is forgotten with them,
     * if it begins anew, or if it is said again at each start of the app once it was.
     */
    @Test
    fun aWeekGoesOnInTheNextSession() = runBlocking {
        val day = 24 * 60 * 60_000L
        val began = System.currentTimeMillis()
        Reservations.now = { began }
        take("one", 1)
        pass()
        val old = Shared.session(app)!!
        Reservations.now = { began + 3 * day }
        Shared.writeSession(app, Shared.Session(old.origin, "another token", old.userId, old.email))
        PhotoBackup.over(app, FamilyWalkWork.sessionKey(old))
        assertNull(week())
        PhotoBackup.follow(app)
        assertEquals(4 * day, week()!!.initialDelayMillis)
        weekOver(Shared.photoWeek(app, old.userId))
        PhotoBackup.over(app, FamilyWalkWork.sessionKey(Shared.session(app)!!))
        PhotoBackup.follow(app)
        assertNull("said already", week())
    }

    /*
     * A pass got to its end as its session did, and somebody is signed in again. Fails if it takes down what that one was shown,
     * or sets a week for them.
     */
    @Test
    fun whatAPassSetsIsForItsOwnSession() {
        shadowOf(app).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        val old = Shared.session(app)!!
        Shared.writeSession(app, Shared.Session(old.origin, "another token", old.userId, old.email))
        BackupNotices.week(app)
        PhotoBackup.wentThrough(app, old)
        assertNull(week())
        assertNull(Shared.photoWeek(app, old.userId))
        assertEquals(1, shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.size)
        // The wipe came, and the same session's words are there still: as it is under way.
        val now = Shared.session(app)!!
        Reservations.wipe(app.filesDir)
        PhotoBackup.wentThrough(app, now)
        assertNull(week())
        assertNull(Shared.photoWeek(app, old.userId))
    }

    /*
     * Android runs the week's job late, and a pass got to its end just before. Fails if the person is told that nothing was backed
     * up for a week, or if the new week is forgotten.
     */
    @Test
    fun aWeekThatBeganAnewIsNotOver() = runBlocking {
        shadowOf(app).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        val day = 24 * 60 * 60_000L
        val began = System.currentTimeMillis()
        Reservations.now = { began }
        take("one", 1)
        pass()
        val old = Shared.photoWeek(app, server.userId)!!
        Reservations.now = { began + 7 * day }
        pass()
        weekOver(old)
        assertEquals(0, shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.size)
        assertEquals(began + 14 * day, Shared.photoWeek(app, server.userId))
        assertEquals(7 * day, week()!!.initialDelayMillis)
    }

    /*
     * The phone's store doesn't answer as the account signs in again, and later doesn't take what it is given. Fails if the week is
     * forgotten by that, or if a pass that couldn't set the new one is taken for done: the old one would be said after it.
     */
    @Test
    fun aStoreThatFailsForgetsNoWeek() = runBlocking {
        val day = 24 * 60 * 60_000L
        val began = System.currentTimeMillis()
        Reservations.now = { began }
        take("one", 1)
        pass()
        val opened = Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
        val store = opened.get(null) as SharedPreferences
        PhotoBackup.over(app, FamilyWalkWork.sessionKey(Shared.session(app)!!))
        Reservations.now = { began + 3 * day }
        try {
            opened.set(null, object : SharedPreferences by store {
                override fun getString(key: String?, other: String?) = if (key == "photo-backup-week") throw SecurityException("busy") else store.getString(key, other)
            })
            PhotoBackup.follow(app)
            assertEquals(0L, week()?.initialDelayMillis)
            assertEquals(ListenableWorker.Result.retry(), weekOver(null))
            opened.set(null, store)
            PhotoBackup.over(app, FamilyWalkWork.sessionKey(Shared.session(app)!!))
            assertEquals(ListenableWorker.Result.success(), weekOver(null))
            assertEquals(4 * day, week()!!.initialDelayMillis)

            opened.set(null, object : SharedPreferences by store {
                // As Android's own: it says what it was told, whether the disk has it or not.
                override fun edit(): SharedPreferences.Editor = store.edit().let { its ->
                    object : SharedPreferences.Editor by its {
                        private var fails = false
                        override fun putString(key: String?, value: String?) = apply { fails = fails || key == "photo-backup-week"; its.putString(key, value) }
                        override fun remove(key: String?) = apply { its.remove(key) }
                        override fun commit() = its.commit() && !fails
                    }
                }
            })
            assertEquals(PhotoBackup.Outcome.RETRY, pass())
            assertEquals(began + 7 * day, Shared.photoWeek(app, server.userId))
        } finally { opened.set(null, store) }
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(began + 10 * day, Shared.photoWeek(app, server.userId))
    }

    /*
     * A week without a pass that got to its end is said once, while backup is on. A pass that waits for Wi-Fi moves nothing.
     */
    @Test
    fun aWeekWithoutBackupIsSaid() = runBlocking {
        fun said() = shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.map { it.extras.getString("android.title") }
        shadowOf(app).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        take("one", 1)
        assertNull(week())
        pass()
        val first = week()!!
        assertEquals(7L * 24 * 60 * 60_000, first.initialDelayMillis)
        assertTrue("on a pass that got to its end", run { pass(); week()!!.id != first.id })
        val still = week()!!.id
        choose(false)
        shadowOf(app.getSystemService(ConnectivityManager::class.java)).setActiveNetworkInfo(null)
        pass()
        assertEquals(still, week()!!.id)
        val due = Shared.photoWeek(app, server.userId)
        weekOver(due)
        assertEquals(listOf("Photos haven’t been backed up for a week"), said())
        BackupNotices.clear(app)
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        assertTrue(Shared.writePhotoWeek(app, server.userId, due))
        weekOver(due)
        assertEquals(emptyList<String>(), said())
        PhotoBackup.follow(app)
        assertNull("off", week())
    }

    /* Videos are off. Fails if a new one goes, or if one that is in HushOS already is counted as gone. */
    @Test
    fun withoutVideosOnlyThePhotosGo() {
        val list = PhotoList(app, vault.mirror, server.userId)
        val target = PhotoTarget(server.workspace, camera, open = false)
        take("photo 1", 1)
        pass()
        val (there, new) = list.known(target).single() to PhotoRef("new")
        val all = listOf(PickedPhoto(there, "a.mp4", "video/mp4", 1, 1), PickedPhoto(new, "b.mp4", "video/mp4", 1, 1), PickedPhoto(PhotoRef("photo"), "c.jpg", "image/jpeg", 1, 1))
        assertEquals(listOf(there, PhotoRef("photo")), list.wanted(target, all, videos = false).map { it.photo })
        assertEquals(all, list.wanted(target, all, videos = true))
    }

    /*
     * Videos are off, and some were on the phone as backup was turned on again, or had a yes. Fails if the screen waits for them
     * for ever, or if it calls all backed up while one that is still being copied has to be compared.
     */
    @Test
    fun whatIsLeftOutIsNotWaitedFor() {
        val list = PhotoList(app, vault.mirror, server.userId)
        val target = PhotoTarget(server.workspace, camera, open = false)
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree), mobileData = true, videos = false)))
        take("one", 1)
        for (name in listOf("a", "b")) storage.entries["$FOLDER/$name.mp4"] = PickedFolderTest.Storage.Entry(FOLDER, "video/mp4", "clip $name", 6, 1)
        val from = PickedFolder(app.contentResolver, tree, list::keyed)
        val (a, b) = from.photos {}.filter { it.isVideo }.map { it.photo }
        list.keepOlder(target, listOf(a), off = false)
        list.mayBeThere(target, from.source, listOf(AskedPhoto(b, "print")), emptyList())
        list.anyway(target, listOf(AskedPhoto(b, "print")))
        fun says() = list.found(target, listOf(from.source))!!.says()
        BackupWatch(list, target, from).listed(list.wanted(target, from.photos {}, videos = false))
        assertEquals("one to send, and nothing else", BackupSays.Going(0, 1), says())
        pass()
        assertTrue("${says()}", says() is BackupSays.Done)
        // On its way to the phone still, and nobody knows what it will be.
        storage.entries["$FOLDER/late.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "late", 4, 1, partial = true)
        from.photos {}
        list.keepOlder(target, from.unlisted, off = false)
        pass()
        assertEquals(BackupSays.Checking(1, 2), says())
    }

    /* The person takes mobile data back, or the folder off the list, while a pass goes on. Fails if anything of the next batch is still sent. */
    @Test
    fun aChoiceTakenBackCountsAtOnce() {
        assertTrue("the network costs nothing", ThisPhone(app) { null }.now().costly)
        for (n in 1L..60L) take("photo $n", n)
        onPut = { choose(false) }
        pass()
        val sent = puts
        assertTrue("$sent", sent in 1..40)
        pass()
        assertEquals(sent, puts)

        choose(true)
        onPut = { assertTrue(Shared.writePhotoBackup(app, server.userId, null)) }
        assertThrows(JobStopped::class.java) { pass() }
        assertTrue(puts < 60)
        // Nothing was there to let go of as it was turned off, and now something is.
        assertTrue(PhotoList.anyWaiting(app))
        assertEquals("nobody tells the server", 1, jobs().size)
    }

    /* A start of the app asks Android for the hourly run of a backup that is on. */
    @Test
    @Config(application = com.hushos.app.HushOSApplication::class)
    fun aStartOfTheAppHasItRunEveryHour() {
        assertEquals(0, jobs().size)
        (app as com.hushos.app.HushOSApplication).onCreate()
        val until = System.currentTimeMillis() + 20_000
        while (jobs().isEmpty() && System.currentTimeMillis() < until) Thread.sleep(20)
        assertEquals(1, jobs().size)
    }

    /* With backup turned off, a photo whose begin got no answer is let go of at the server, once. */
    @Test
    fun whatWasBegunUnheardIsLetGoOfOnceTurnedOff() {
        take("one", 1)
        server.dropReply = { _, path -> path.endsWith("begin-batch") }
        pass()
        assertEquals(1, server.uploadsHeld.size)
        server.dropReply = null
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        assertTrue(PhotoList.anyWaiting(app))
        pass()
        assertEquals(emptySet<String>(), server.uploadsHeld)
        assertFalse(PhotoList.anyWaiting(app))
    }

    /* Backup is off, so no hourly look comes. Fails if nobody asks again about what the server couldn't let go of, be it one whose begin got no answer, or one that waited and that no record could be made of. */
    @Test
    fun whatIsNotSettledBringsAnotherPassOnceTurnedOff() {
        val routes = server.extraRoutes!!
        var down = ""
        server.extraRoutes = { method, path, query, body -> if (path.last() == down) 503 to JSONObject().put("message", "Down.") else routes(method, path, query, body) }
        take("one", 1)
        server.dropReply = { _, path -> path.endsWith("begin-batch") }
        pass()
        server.dropReply = null
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        server.refusesInBatch = { "unavailable" }
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
        server.refusesInBatch = { null }
        down = "abort"
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
        assertEquals(1, server.uploadsHeld.size)
        down = ""
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(emptySet<String>(), server.uploadsHeld)

        choose(true)
        down = "complete-batch"
        pass()
        assertEquals(1, server.uploadsHeld.size)
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        down = "abort"
        // The record of uploads that the next start asks about can't be written, either.
        val rename = Reservations.rename
        Reservations.rename = { _, _ -> false }
        try { assertEquals(PhotoBackup.Outcome.RETRY, pass()) } finally { Reservations.rename = rename }
        down = ""
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * A photo whose bytes are all there, but that couldn't be finished, and then its folder is taken off the list. Fails if it still
     * becomes a file, if the server keeps its room, or if one of a folder that is still picked is sent again.
     */
    @Test
    fun aSentPhotoOfAFolderTakenOffTheListIsNotFinished() {
        val routes = server.extraRoutes!!
        var away = true
        server.extraRoutes = { method, path, query, body -> if (away && path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else routes(method, path, query, body) }
        take("one", 1)
        pass()
        // Its folder is still picked: no byte of it goes twice.
        away = false
        val before = puts
        pass()
        assertEquals(setOf("one.jpg"), there())
        assertEquals(before, puts)
        away = true
        take("two", 2)
        pass()
        assertEquals(1, server.uploadsHeld.size)
        away = false
        storage.entries[OTHER] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(DocumentsContract.buildTreeDocumentUri("photos.test", OTHER)), true)))
        pass()
        assertEquals(setOf("one.jpg"), there())
        assertEquals(emptySet<String>(), server.uploadsHeld)
        assertFalse(PhotoList.anyWaiting(app))
    }

    /*
     * The folder is taken off the list, or backup turned off, as the last byte goes up and as the server is asked who may see the
     * photo. Fails if the photo becomes a file all the same.
     */
    @Test
    fun aFolderTakenOffAtTheLastByteMakesNoFile() {
        val other = BackupChoice(listOf(DocumentsContract.buildTreeDocumentUri("photos.test", OTHER)), true)
        storage.entries[OTHER] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        for ((n, change) in listOf(null, other).withIndex()) {
            // Turned off, this phone's folder in HushOS goes too.
            assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(BackupPlace(server.workspace, camera)) })
            choose(true)
            take("photo $n", n + 1L)
            onPut = { assertTrue(Shared.writePhotoBackup(app, server.userId, change)) }
            assertThrows(JobStopped::class.java) { pass() }
            onPut = {}
            pass()
            assertEquals(emptySet<String>() to emptySet<String>(), there() to server.uploadsHeld)
            storage.entries.keys.removeAll { it.endsWith(".jpg") }
        }
        // And the job comes again, for the folders that are left.
        choose(true)
        take("again", 9)
        onPut = { assertTrue(Shared.writePhotoBackup(app, server.userId, other)) }
        assertEquals(ListenableWorker.Result.retry(), runBlocking { job().doWork() })
    }

    /*
     * The phone's store can't read the choice for a while: before a pass, and in the middle of one. Fails if that is taken for
     * "off": the hourly look is cancelled then, and what was on its way let go of, without a word to the person.
     */
    @Test
    fun aChoiceThatCantBeReadIsNotOff() {
        val list = PhotoList(app, vault.mirror, server.userId)
        fun waiting() = list.waiting().filterNot { it.left }.map { it.uploadId }
        take("one", 1)
        PhotoBackup.follow(app)
        val hourly = jobs().single().id
        list.wait(BackupSent("mine", server.workspace, camera, Copy("n", "v"), listOf("etag"), null, "sealed", source = PickedFolder(app.contentResolver, tree, list::keyed, Shared.photoBackup(app, server.userId)!!.turns[tree]).picking))
        // As the Keystore refuses it: the item is there, and nothing opens it.
        val store = Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
        val plain = store.get(null) as SharedPreferences
        var shut = true
        store.set(null, object : SharedPreferences by plain {
            override fun getString(key: String?, default: String?) = if (shut && key == "photo-backup") throw SecurityException("no key") else plain.getString(key, default)
        })

        PhotoBackup.follow(app)
        assertEquals("the hourly look stays", listOf(hourly), jobs().map { it.id })
        assertEquals("a folder would count as picked anew", false, Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree), false)))
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
        assertEquals(ListenableWorker.Result.retry(), runBlocking { job().doWork() })
        assertEquals(listOf("mine") to 0, waiting() to puts)

        shut = false
        list.waited("mine")
        val complete = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else complete(method, path, query, body) }
        onPut = { shut = true }
        val ended = runCatching { pass() }
        assertTrue("$ended", ended.getOrNull() == PhotoBackup.Outcome.RETRY || ended.exceptionOrNull() is JobStopped)
        assertEquals("one more is on its way", 1 to 1, puts to jobs().size)
        assertEquals(1, waiting().size)
        shut = false
        onPut = {}
        server.extraRoutes = complete
        // As the network is looked at, before all, before a folder or by the run itself: that is nothing to wait for Wi-Fi for.
        for (at in 1..3) {
            var looks = 0
            val met = PhotoBackup.run(app, { ask -> object : BackupPhone by ThisPhone(app, choice = ask) {
                override fun now() = BackupNow(online = true, costly = true, low = false, asked = false).also { if (++looks == at) shut = true }
            } }, { Vault(app, vault.api) })
            assertEquals(PhotoBackup.Outcome.RETRY to at, met to looks)
            shut = false
        }
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(setOf("one.jpg"), there())
    }

    /*
     * Who is signed in, or the key of the list, can't be read for a while: before a pass, and in the middle of one. Fails if that
     * passes for somebody else (the hourly look is cancelled then), for a pass that is done, or for a list that has no key yet: a
     * new one would forget what is there, and which photos the person left out.
     */
    @Test
    fun whatCantBeReadIsNoAnswer() {
        PhotoBackup.follow(app)
        val hourly = jobs().single().id
        take("one", 1)
        pass()
        assertEquals(1, puts)
        val held = Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
        val plain = held.get(null) as SharedPreferences
        var shut = ""
        held.set(null, object : SharedPreferences by plain {
            override fun getString(key: String?, default: String?) = if (key == shut) throw SecurityException("no key") else plain.getString(key, default)
        })
        for (what in listOf("session", "photo-list")) {
            val worker = job()
            shut = what
            assertEquals(what, PhotoBackup.Outcome.RETRY, pass())
            assertEquals(what, ListenableWorker.Result.retry(), runBlocking { worker.doWork() })
            assertEquals(what, listOf(hourly) to 1, jobs().map { it.id } to puts)
            shut = ""
        }
        take("two", 2)
        val worker = job()
        onPut = { shut = "session" }
        assertEquals(ListenableWorker.Result.retry(), runBlocking { worker.doWork() })
        shut = ""
        onPut = {}
        // As the folder is listed, when the next to ask is the job itself.
        val again = job()
        storage.onList = { shut = "session" }
        assertEquals(ListenableWorker.Result.retry(), runBlocking { again.doWork() })
        assertEquals("the folder was asked", "session", shut)
        storage.onList = {}
        shut = ""
        assertEquals(PhotoBackup.Outcome.RETRY, pass(vaultFor = { null }))
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(setOf("one.jpg", "two.jpg") to emptySet<String>(), there() to server.uploadsHeld)
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        assertEquals("what is left of it is let go of later", PhotoBackup.Outcome.RETRY, pass(vaultFor = { null }))
        // Whose the phone's things are can't be read, either.
        val owner = java.io.File(app.filesDir, "account-owner")
        val whose = owner.takeIf { it.exists() }?.readBytes()
        owner.delete()
        assertTrue(owner.mkdir())
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
        owner.delete()
        whose?.let(owner::writeBytes)
    }

    /*
     * The disk doesn't take a choice, though the store says from then on that it has it. Fails if the screen or a pass goes by it,
     * also while it is being written: folders the person never got to see as chosen would go up, until the phone starts again.
     */
    @Test
    fun aChoiceTheDiskRefusedNeverCounted() {
        val held = Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
        val plain = held.get(null) as SharedPreferences
        var refuses = true
        val met = java.util.concurrent.LinkedBlockingQueue<Boolean>()
        held.set(null, object : SharedPreferences by plain {
            override fun edit(): SharedPreferences.Editor = plain.edit().let { real -> object : SharedPreferences.Editor by real {
                override fun putString(key: String?, value: String?) = apply { real.putString(key, value) }
                override fun remove(key: String?) = apply { real.remove(key) }
                override fun commit(): Boolean {
                    real.commit()
                    if (!refuses) return true
                    // A pass that looks just now.
                    Thread { met += Shared.photoBackup(app, server.userId)!!.mobileData }.apply { start(); join(200) }
                    return false
                }
            } }
        })
        val before = Shared.photoBackup(app, server.userId)!!
        for (its in listOf(BackupChoice(listOf(tree), false), null)) {
            assertFalse(Shared.writePhotoBackup(app, server.userId, its))
            assertEquals(before.record().toString(), Shared.photoBackup(app, server.userId)?.record()?.toString())
        }
        repeat(4) { assertEquals(true, met.poll(5, java.util.concurrent.TimeUnit.SECONDS)) }
        refuses = false
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree), false)))
        assertFalse(Shared.photoBackup(app, server.userId)!!.mobileData)
    }

    /*
     * Two large folders, and Android stops each pass long before the first is through. Fails if a pass begins with the same one
     * again: the other's photos, or its edits, would wait until all of that one's are there.
     */
    @Test
    fun aLargeFolderHoldsUpNoOther() {
        val other = DocumentsContract.buildTreeDocumentUri("photos.test", "other")
        storage.entries["other"] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree, other), true)))
        for ((how, day) in listOf("new" to 1L, "edited" to 2L)) {
            // New ones: by turns a pass for them alone and one for all, and neither kind may leave one of the folders to the other.
            // Edits go only in one for all.
            val first = List(4) { turn ->
                for (n in 1..3) for (folder in listOf(FOLDER, "other")) storage.entries["$folder/$turn $n.jpg"] =
                    PickedFolderTest.Storage.Entry(folder, "image/jpeg", "$how $turn $n of $folder", "$how $turn $n of $folder".length.toLong(), day)
                var stop = false
                onPut = { stop = true }
                val before = storage.read.size
                assertThrows(JobStopped::class.java) { pass { if (stop) throw JobStopped() } }
                storage.read[before].substringBeforeLast('/')
            }
            val next = if (how == "new") 2 else 1
            for (at in 0..1) assertEquals("$how $first", setOf(FOLDER, "other"), setOf(first[at], first[at + next]))
            onPut = {}
            pass()
        }
        assertEquals("each once", 48, puts)
    }

    /*
     * An older file in HushOS has to be read to know whether it is a photo here, and Android stops each pass among the new photos.
     * Fails if no pass ever compares it: the phone would read its own photo again each time, for nothing.
     */
    @Test
    fun whatHasToBeComparedGetsItsTurn() {
        val other = DocumentsContract.buildTreeDocumentUri("photos.test", "other")
        storage.entries["other"] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree, other), true)))
        server.file(camera, "old.jpg", "photo old".toByteArray(), mime = "image/jpeg")
        take("old", 1)
        val list = PhotoList(app, vault.mirror, server.userId)
        fun compared() = BackupStands.IN_HUSHOS in list.stood(PhotoTarget(server.workspace, camera, open = false)).values
        for (n in 1..2) {
            assertFalse(compared())
            storage.entries["other/$n.jpg"] = PickedFolderTest.Storage.Entry("other", "image/jpeg", "new $n", 5, n.toLong())
            var stop = false
            onPut = { stop = true }
            assertThrows(JobStopped::class.java) { pass { if (stop) throw JobStopped() } }
        }
        assertTrue(compared())
    }

    /*
     * A lock comes while an editor's text can't be put away, so the keys stay behind the lock screen. Fails if a pass under way
     * goes on sending there.
     */
    @Test
    fun aPassEndsBehindTheLockScreen() {
        val lock = LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000003", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val key = randomBytes(32u)
        val goOn = AppLock.goOn
        AppLock.goOn = { it() }
        val leaves = AppLock.keepsWork { false }
        try {
            assertTrue(AppLock.turnOn(app, Shared.session(app)!!, lock, key))
            for (n in 1L..60L) take("photo $n", n)
            onPut = { AppLock.lock(app) }
            assertEquals(ListenableWorker.Result.success(), runBlocking { job().doWork() })
            assertEquals(AppLock.State.COVERED, AppLock.look(app))
            assertTrue("$puts", puts in 1..40)
        } finally { leaves(); AppLock.forget(); AppLock.goOn = goOn }
    }

    /* She pressed "Back up now" on a low battery and opens the app again. Fails if the job that waits is replaced by one that heeds the battery. */
    @Test
    fun anUnlockLeavesWhatWasAskedFor() {
        choose(false)
        PhotoBackup.once(app, asked = true)
        val asked = jobs().single().id
        PhotoBackup.goOn(app)
        assertEquals(2, jobs().size)
        assertTrue(asked in jobs().map { it.id })
    }

    /*
     * The app is locked as a photo goes up, with another one there whole, and is still locked at the next hour. Fails if either look
     * counts as failed or lets go of the whole one, if a drive is opened meanwhile, or if nothing begins at the unlock.
     */
    @Test
    fun aLockedPhoneKeepsWhatWaits() {
        val lock = LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000002", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val key = randomBytes(32u)
        val goOn = AppLock.goOn
        AppLock.goOn = { it() }
        try {
            assertTrue(AppLock.turnOn(app, Shared.session(app)!!, lock, key))
            PhotoBackup.follow(app)
            take("one", 2)
            take("two", 1)
            val list = PhotoList(app, vault.mirror, server.userId)
            fun whole() = list.waiting().filterNot { it.left }.map { it.uploadId }
            onPut = { if (puts == 2) AppLock.lock(app) }
            assertEquals(ListenableWorker.Result.success(), runBlocking { job().doWork() })
            onPut = {}
            val held = whole()
            assertEquals(1 to 2, held.size to puts)
            val before = server.requests.size
            assertEquals(ListenableWorker.Result.success(), runBlocking { job().doWork() })
            assertEquals("nothing is asked for a locked drive", emptyList<String>(), server.requests.drop(before))
            assertEquals(held to 1, whole() to jobs().size)

            assertTrue(AppLock.unlock(app, lock, key))
            assertEquals("one at once, beside the hourly", 2, jobs().size)
            assertEquals(ListenableWorker.Result.success(), runBlocking { job().doWork() })
            // The lock ended the drive this test had open.
            vault = Vault(app, DriveApi(Shared.session(app)!!))
            assertEquals(setOf("one.jpg", "two.jpg"), there())
            assertEquals("the whole one was sent once", 3, puts)
        } finally { AppLock.forget(); AppLock.goOn = goOn }
    }

    /* Backup is turned on again while a clean-up of what was left still opens the drive. Fails if it lets go of the new run's photos. */
    @Test
    fun aCleanUpThatComesLateTakesNothing() {
        val list = PhotoList(app, vault.mirror, server.userId)
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        assertEquals(PhotoBackup.Outcome.RETRY, pass(vaultFor = {
            choose(true)
            list.wait(BackupSent("new", server.workspace, camera, Copy("n", "v"), listOf("etag"), null, "sealed", source = "picked"))
            Vault(app, vault.api)
        }))
        assertFalse(list.waiting().single().left)
        list.waited("new")
    }

    /*
     * A photo waits to be finished, its folder is taken off the list and the photo deleted on the phone, and then the folder is
     * picked again. Fails if the photo becomes a file all the same.
     */
    @Test
    fun aFolderPickedAgainBeginsAnew() {
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else routes(method, path, query, body) }
        take("one", 1)
        pass()
        assertEquals(1, server.uploadsHeld.size)
        server.extraRoutes = routes
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        storage.entries.remove("$FOLDER/one.jpg")
        choose(true)
        take("two", 2)
        pass()
        assertEquals(setOf("two.jpg") to emptySet<String>(), there() to server.uploadsHeld)
        // Mobile data changed, and it is the same choice still: nothing on its way is lost by that.
        val before = Shared.photoBackup(app, server.userId)!!
        choose(false)
        assertTrue(Shared.photoBackup(app, server.userId)!!.keeps(before))
    }

    /*
     * Another pass sent a photo of a folder this one never knew of, which was taken off the list since, and it is this one's turn
     * now. Fails if the photo becomes a file.
     */
    @Test
    fun aPassFinishesNothingOfAFolderThatIsOff() {
        take("one", 1)
        val list = PhotoList(app, vault.mirror, server.userId)
        var looks = 0
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.endsWith("documents/backup") && looks++ == 0) list.wait(BackupSent("b", server.workspace, camera, Copy("n", "v"), listOf("etag"), null, "sealed", source = "b"))
        }
        val asked = ArrayList<String>()
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.last() == "complete-batch") asked += body.toString()
            if (path.last() == "abort") 200 to JSONObject().put("aborted", true) else routes(method, path, query, body)
        }
        pass()
        server.beforeAnswer = null
        assertTrue(looks > 0)
        assertTrue("$asked", asked.size == 1 && "\"b\"" !in asked.single())
        assertEquals(setOf("one.jpg") to emptyList<BackupSent>(), there() to list.waiting())
    }

    /* The server is silent as fifty photos are let go of. Fails if each waits for an answer of its own, or if one is forgotten. */
    @Test
    fun aSilentServerIsAskedOnce() {
        val list = PhotoList(app, vault.mirror, server.userId)
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") 503 to JSONObject().put("message", "Down.") else routes(method, path, query, body) }
        for (n in 1..5) list.wait(BackupSent("b$n", server.workspace, camera, Copy("n", "v"), listOf("etag"), null, "sealed", source = "b"))
        pass()
        assertEquals(1, server.requests.filter { it.endsWith("/abort") }.distinct().size)
        assertEquals(emptyList<BackupSent>(), list.waiting())
        val asked = ArrayList<String>()
        Reservations.settleAll(app) { upload, _ -> asked += upload; Reservations.Abort.RELEASED }
        assertEquals((1..5).map { "b$it" }, asked.sorted())
    }

    /*
     * Two picked folders, the first with a video that takes days, and a photo comes to the second as the video goes. Fails if a
     * photo of the second waits for the video, or if a part of the video is sent twice for it.
     */
    @Test
    fun noFoldersPhotosWaitForAnothersLargeVideo() {
        val other = DocumentsContract.buildTreeDocumentUri("photos.test", "other")
        fun there(day: Long) { storage.entries["other"] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, day) }
        fun photo(name: String, day: Long) { storage.entries["other/$name.jpg"] = PickedFolderTest.Storage.Entry("other", "image/jpeg", "photo $name", 6L + name.length, day) }
        there(1)
        photo("late", 1)
        val video = "v".repeat(66 shl 20)
        storage.entries["$FOLDER/long.mp4"] = PickedFolderTest.Storage.Entry(FOLDER, "video/mp4", video, video.length.toLong(), 5)
        assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree, other), true)))
        val files = ArrayList<Int>()
        PhotoBackup.betweenLooks = 0
        try {
            onPut = {
                files += synchronized(server.requests) { server.requests.count { it.endsWith("complete-batch") } }
                if (puts == 4) { photo("later", 2); there(2) }
            }
            assertEquals(PhotoBackup.Outcome.DONE, pass())
        } finally { PhotoBackup.betweenLooks = 10_000_000_000L }
        assertEquals(setOf("late.jpg", "later.jpg", "long.mp4"), there())
        // The first is there before a part of the video goes, and the one that came meanwhile before its last.
        assertEquals("$files", listOf(0, 1) to 2, files.take(2) to files.last())
        assertTrue("parts of the video after it: $files", files.count { it == 2 } > 1)
        assertEquals("nine parts and two photos", 11, puts)
    }

    /* A photo is taken while a pass goes on. Fails if it waits for the next pass, an hour later. */
    @Test
    fun aPhotoTakenMeanwhileGoesToo() {
        for (n in 1L..60L) take("photo $n", n)
        PhotoBackup.betweenLooks = 0
        try {
            onPut = {
                onPut = {}
                take("new", 99)
                storage.entries[FOLDER] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 2)
            }
            pass()
        } finally { PhotoBackup.betweenLooks = 10_000_000_000L }
        assertTrue("new.jpg" in there())
        assertEquals(61, puts)
    }

    /* Fails if a job of a session that is over asks the server anything for the one signed in now. */
    @Test
    fun aVaultIsOnlyForItsOwnSession() {
        val asked = server.requests.size
        assertNull(jobVault(app, false) { false })
        assertNull(jobVault(app, true) { false })
        assertEquals(asked, server.requests.size)
    }

    /* What is left of a folder that is picked no more, and the only place in HushOS is gone. Fails if the server keeps its room because no run begins. */
    @Test
    fun whatIsLeftGoesWithoutARun() {
        val family = "44444444-0000-4000-8000-000000000001"
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") 200 to JSONObject().put("aborted", true) else routes(method, path, query, body) }
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(BackupPlace(family, camera)) })
        val list = PhotoList(app, vault.mirror, server.userId).apply { keepFamily(family, "group") }
        list.wait(BackupSent("one", family, camera, Copy("n", "v"), listOf("etag"), null, "sealed", source = "off"))
        assertEquals(PhotoBackup.Outcome.DONE, pass(vaultFor = { if (it) throw FamilyFailure.notInFamily else Vault(app, vault.api) }))
        assertEquals(emptyList<BackupSent>(), list.waiting())
    }

    /* The folder on the phone is picked still, and the one in HushOS no more. Fails if the server keeps its room for what was on its way there. */
    @Test
    fun whatWasOnItsWayToNowhereIsLetGoOf() {
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") 200 to JSONObject().put("aborted", true) else routes(method, path, query, body) }
        val list = PhotoList(app, vault.mirror, server.userId)
        val from = PickedFolder(app.contentResolver, tree, list::keyed, Shared.photoBackup(app, server.userId)!!.turns[tree]).picking
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { emptyList() })
        // One that a pass still had in hand as the choice was made.
        list.wait(BackupSent("one", server.workspace, camera, Copy("n", "v"), listOf("etag"), null, "sealed", source = from, choice = list.choice(BackupPlace(server.workspace, camera))))
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(emptyList<BackupSent>(), list.waiting())
    }

    /* The phone leaves its network halfway. Fails if a family's folder is still opened then, which reads the whole family over whatever is left. */
    @Test
    fun aFamilyIsNotOpenedWhereNothingMayGo() {
        for (n in 1L..60L) take("photo $n", n)
        val family = "44444444-0000-4000-8000-000000000001"
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(BackupPlace(server.workspace, camera), BackupPlace(family, camera)) })
        PhotoList(app, vault.mirror, server.userId).keepFamily(family, "group")
        onPut = { shadowOf(app.getSystemService(ConnectivityManager::class.java)).setActiveNetworkInfo(null) }
        assertEquals(PhotoBackup.Outcome.DONE, pass(vaultFor = { if (it) throw AssertionError("a family's vault") else Vault(app, vault.api) }))
        assertTrue("$puts", puts in 1..40)
    }

    /* Signed in anew while a look still waits for Wi-Fi. Fails if the old session's, which does nothing any more, stands in the way of the new one's. */
    @Test
    fun anOldSessionsLookIsNotInTheWay() {
        PhotoBackup.once(app, asked = false)
        PhotoBackup.once(app, asked = false)
        assertEquals(1, jobs().size)
        Shared.writeSession(app, Shared.session(app)!!.copy(token = "another"))
        PhotoBackup.once(app, asked = false)
        assertEquals(2, jobs().size)
        WorkManager.getInstance(app).cancelAllWork()

        // Nor is its hourly look taken for the new one's, nor do they cancel each other's.
        val before = job()
        PhotoBackup.follow(app)
        Shared.writeSession(app, Shared.session(app)!!.copy(token = "a third"))
        PhotoBackup.follow(app)
        assertEquals(2, jobs().size)
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        PhotoBackup.follow(app)
        assertEquals(1, jobs().size)
        // The old one ends itself the next time it comes.
        assertEquals(ListenableWorker.Result.success(), runBlocking { before.doWork() })
        assertEquals(emptyList<WorkInfo>(), jobs())
    }

    /*
     * A large video partly sent, and its folder is taken off the list. Fails if the server keeps its room for it, or if one of a
     * folder that is still picked goes with it.
     */
    @Test
    fun aFolderTakenOffTheListLetsGoOfItsVideos() {
        val list = PhotoList(app, vault.mirror, server.userId)
        fun video(id: String, source: String) = list.wait(BackupSent(id, server.workspace, camera, Copy("n$id", "v$id"), listOf("etag"), null, "sealed",
            large = LargeSent("parts", PhotoRef(id), PickedFolder.ERA, null, false, 1, source), source = source))
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") 200 to JSONObject().put("aborted", true) else routes(method, path, query, body) }
        video("one", "picked")
        video("two", "off")
        list.onlyFrom(setOf("picked"))
        assertEquals(listOf("two"), list.waiting().filter { it.left }.map { it.uploadId })
        fun aborted() = server.requests.filter { it.endsWith("/abort") }.map { it.split("/").let { path -> path[path.size - 2] } }
        pass()
        assertEquals(listOf("one", "two"), aborted().sorted())
        assertEquals(emptyList<BackupSent>(), list.waiting())
        // The last one, or backup turned off: no run goes on after that, and it is let go of all the same.
        video("three", "picked")
        assertTrue(Shared.writePhotoBackup(app, server.userId, null))
        PhotoBackup.follow(app)
        assertEquals(1, jobs().size)
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals("three", aborted().last())
        PhotoBackup.follow(app)
        assertEquals("a phone that backs nothing up is left in peace", emptyList<WorkInfo>(), jobs())
        // No place is chosen, though a folder still is.
        choose(true)
        video("four", "picked")
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { emptyList() })
        list.onlyFrom(emptySet())
        pass()
        assertEquals("four", aborted().last())
    }

    /*
     * Fails if a phone that has to wait for Wi-Fi reads the whole drive over mobile data first, or if a pass that another one was
     * in the way of is forgotten.
     */
    @Test
    fun aPassAsksNothingWhereNothingMayGo() {
        take("one", 1)
        choose(false)
        shadowOf(app.getSystemService(ConnectivityManager::class.java)).setActiveNetworkInfo(null)
        assertEquals(PhotoBackup.Outcome.DONE, pass(vaultFor = { throw AssertionError("a vault for nothing") }))
        choose(true)
        PhotoBackup.once(app, asked = true)
        assertEquals(NetworkType.CONNECTED, jobs().single().constraints.requiredNetworkType)
        choose(false)
        PhotoBackup.once(app, asked = true)
        assertEquals(NetworkType.UNMETERED, jobs().single().constraints.requiredNetworkType)
    }

    @Test
    fun aPassThatFoundAnotherOneComesAgain() {
        for (n in 1L..2L) take("photo $n", n)
        choose(true)
        var other: PhotoBackup.Outcome? = null
        onPut = { onPut = {}; Thread { other = pass() }.apply { start(); join() } }
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        assertEquals(PhotoBackup.Outcome.RETRY, other)
    }

    /* She left the family, or the folder is gone. Fails if the whole pass goes round and round for it, if the screen says nothing of it, or if a family nobody could ask about is given up. */
    @Test
    fun aFolderThatIsGoneIsNotTriedAgain() {
        val family = "44444444-0000-4000-8000-000000000001"
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(BackupPlace(family, camera)) })
        PhotoList(app, vault.mirror, server.userId).keepFamily(family, "group")
        val list = PhotoList(app, vault.mirror, server.userId)
        val from = PickedFolder(app.contentResolver, tree, list::keyed).source
        fun with(error: Exception) = pass(vaultFor = { if (it) throw error else Vault(app, vault.api) }) to list.found(PhotoTarget(family, camera, open = false), listOf(from))!!.seen.end
        // And the screen hears why, though no run began.
        assertEquals(PhotoBackup.Outcome.RETRY to BackupEnd.LATER, with(Unreachable()))
        assertEquals(PhotoBackup.Outcome.DONE to BackupEnd.GONE, with(FamilyFailure.notInFamily))
        assertEquals(PhotoBackup.Outcome.DONE to BackupEnd.TRASH, with(ApiError(409, "In the Trash.", "trashed")))
    }

    /* Somebody else signs in while a job goes on. Fails if it backs up the rest all the same. */
    @Test
    fun aJobEndsWithItsSession() = runBlocking {
        for (n in 1L..60L) take("photo $n", n)
        onPut = { Shared.writeSession(app, Shared.session(app)!!.copy(token = "another")) }
        assertEquals(ListenableWorker.Result.success(), job().doWork())
        assertTrue("$puts", puts in 1..40)
    }

    /* The store is away. Fails if the pass isn't tried again, or if a folder nobody may open any more is, for ever. */
    @Test
    fun onlyWhatPassesIsTriedAgain() {
        for (n in 1L..4L) take("photo $n", n)
        storage.granted = false
        assertEquals(PhotoBackup.Outcome.DONE, pass())
        storage.granted = true
        server.storeStatus = { _, _ -> 503 }
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
    }

    /*
     * Fails if a job of a session that ended backs up for the one signed in now, if an hourly look costs mobile data the person
     * didn't allow, or if a sign-out leaves the job or the choice, which names a folder.
     */
    @Test
    fun theJobIsItsSessionsAlone() = runBlocking {
        take("one", 1)
        val old = TestListenableWorkerBuilder<PhotoBackupWorker>(app).setInputData(workDataOf(PhotoBackup.SESSION to "another", PhotoBackup.ASKED to true)).build()
        assertEquals(ListenableWorker.Result.success(), old.doWork())
        assertEquals(0, puts)

        choose(false)
        PhotoBackup.follow(app)
        assertEquals(NetworkType.UNMETERED, jobs().single().constraints.requiredNetworkType)
        assertTrue(jobs().single().constraints.requiresBatteryNotLow())
        choose(true)
        PhotoBackup.follow(app)
        assertEquals(NetworkType.CONNECTED, jobs().single().constraints.requiredNetworkType)
        assertEquals(WorkInfo.State.ENQUEUED, jobs().single().state)

        AccountStore.of(app).wipe()
        assertEquals(emptyList<WorkInfo>(), jobs())
        assertNull(Shared.photoBackup(app, server.userId))
    }

    /* Fails if a phone on power counts as low or a used one at a fifth doesn't, or if the battery saver is overlooked. */
    @Test
    fun whatHoldsAPhoneUp() {
        val phone = ThisPhone(app) { BackupChoice(emptyList(), true) }
        fun battery(level: Int, plugged: Int) = app.sendStickyBroadcast(Intent(Intent.ACTION_BATTERY_CHANGED).putExtra(BatteryManager.EXTRA_LEVEL, level).putExtra(BatteryManager.EXTRA_SCALE, 100).putExtra(BatteryManager.EXTRA_PLUGGED, plugged))
        battery(20, 0)
        assertTrue(phone.now().low)
        assertFalse(phone.charging)
        battery(5, BatteryManager.BATTERY_PLUGGED_USB)
        assertFalse(phone.now().low)
        assertTrue(phone.charging)
        battery(21, 0)
        assertFalse(phone.now().low)
        shadowOf(app.getSystemService(PowerManager::class.java)).setIsPowerSaveMode(true)
        assertTrue(phone.now().low)
        assertTrue(phone.now().online)
        val network = app.getSystemService(ConnectivityManager::class.java)
        shadowOf(network).setActiveNetworkInfo(ShadowNetworkInfo.newInstance(NetworkInfo.DetailedState.CONNECTED, ConnectivityManager.TYPE_WIFI, 0, true, NetworkInfo.State.CONNECTED))
        assertFalse(phone.now().costly)
        val its = ShadowNetworkCapabilities.newInstance()
        shadowOf(its).addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
        shadowOf(network).setNetworkCapabilities(network.activeNetwork, its)
        assertTrue("a plan without a limit is mobile data all the same", phone.now().costly)
        shadowOf(network).setActiveNetworkInfo(null)
        assertFalse(phone.now().online)
        assertTrue(phone.room!! > 0)
    }

    private companion object { const val FOLDER = "primary:DCIM/Camera"; const val OTHER = "primary:DCIM/Other" }
}
