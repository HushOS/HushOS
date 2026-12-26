package com.hushos.app.data.photos

import android.content.Intent
import android.net.ConnectivityManager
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
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.LargeSent
import com.hushos.app.data.vault.Vault
import com.hushos.core.BackupPlace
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
import org.robolectric.annotation.Config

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
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun choose(mobileData: Boolean) = assertTrue(Shared.writePhotoBackup(app, server.userId, BackupChoice(listOf(tree), mobileData)))
    private fun take(name: String, day: Long) {
        storage.entries["$FOLDER/$name.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "photo $name", "photo $name".length.toLong(), day)
    }
    private fun pass(checkStop: () -> Unit = {}) = PhotoBackup.run(app, { ThisPhone(app, choice = it) }, { Vault(app, vault.api) }, checkStop = checkStop)
    private fun there() = Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }.toSet()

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
    }

    /*
     * A large video partly sent, and its folder is taken off the list. Fails if the server keeps its room for it, or if one of a
     * folder that is still picked goes with it.
     */
    @Test
    fun aFolderTakenOffTheListLetsGoOfItsVideos() {
        val list = PhotoList(app, vault.mirror, server.userId)
        fun video(id: String, source: String) = list.wait(BackupSent(id, server.workspace, camera, Copy("n$id", "v$id"), listOf("etag"), null, "sealed",
            large = LargeSent("parts", PhotoRef(id), PickedFolder.ERA, null, false, 1, source)))
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") 200 to JSONObject().put("aborted", true) else routes(method, path, query, body) }
        video("one", "picked")
        video("two", "off")
        list.onlyFrom(setOf("picked"))
        assertEquals(listOf("two"), list.waiting().filter { it.left }.map { it.uploadId })
        pass()
        assertEquals(setOf("one", "two"), server.requests.filter { it.endsWith("/abort") }.map { it.split("/").let { path -> path[path.size - 2] } }.toSet())
        assertEquals(emptyList<BackupSent>(), list.waiting())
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
        fun jobs() = WorkManager.getInstance(app).getWorkInfosByTag(PhotoBackup.TAG).get().filterNot { it.state.isFinished }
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
        shadowOf(app.getSystemService(ConnectivityManager::class.java)).setActiveNetworkInfo(null)
        assertFalse(phone.now().online)
        assertTrue(phone.room!! > 0)
    }

    private companion object { const val FOLDER = "primary:DCIM/Camera" }
}
