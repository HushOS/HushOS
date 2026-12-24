package com.hushos.app.data.photos

import android.content.Context
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.sync
import com.hushos.app.data.vault.Vault
import com.hushos.core.BackupChange
import com.hushos.core.BackupPlace
import com.hushos.core.BackupRow
import com.hushos.core.DocumentContext
import com.hushos.core.PhotoContext
import com.hushos.core.PhotoDetails
import com.hushos.core.PhotoKind
import com.hushos.core.PhotoPair
import com.hushos.core.PhotoSpace
import com.hushos.core.PhotoSpot
import com.hushos.core.PhotoTaken
import com.hushos.core.VersionContext
import com.hushos.core.backupRecordRead
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.documentSeal
import com.hushos.core.photoAttribute
import com.hushos.core.photoSeal
import com.hushos.core.photoTimeline
import com.hushos.core.versionOpen
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * The photos' index kept in step with the catalogue (PhotoKeeper, VaultPhotos), against the fake server's feed. What it gets
 * wrong a person sees: a photo that was deleted, one missing, all of them gone after a start without a network, or somebody
 * else's left on the phone. The iPhone's twin is PhotoKeeperTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhotoKeeperTest {
    private val day = 86_400_000L
    private val noon = 1_700_000_000_000L
    private val server = FakeDrive()
    private lateinit var context: Context
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val a = server.folder(server.root, "A")
    private val b = server.folder(server.root, "B")
    /* What the server says of Photos: null for no answer. */
    @Volatile private var on: Boolean? = true
    /* Another device's backup record, and whether it can be read. */
    @Volatile private var record: String? = null
    @Volatile private var recordDown = false

    private val kept get() = File(File(context.noBackupFilesDir, PhotoFile.DIR), server.workspace)

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("photo-keeper-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
        val down = 503 to JSONObject().put("message", "Down.")
        server.extraRoutes = { method, path, _, _ ->
            when {
                path.lastOrNull() == "capabilities" -> on?.let { 200 to JSONObject().put("photos", it) } ?: down
                method == "GET" && path.takeLast(2) == listOf("documents", "backup") -> if (recordDown) down else 200 to JSONObject().put(
                    "document", record?.let { JSONObject().put("kind", "backup").put("version", 1).put("envelope", it).put("updatedAt", "") } ?: JSONObject.NULL)
                else -> null
            }
        }
    }

    @After
    fun close() {
        scope.cancel()
        freshMirror()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun freshMirror() {
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        context.deleteDatabase("mirror.db")
    }

    /* The app started: a vault that hasn't built its catalogue. */
    private fun start() = Vault(context, DriveApi(Shared.session(context)!!)).also { it.savedWorkspaceFirst = true }

    /* A picture in `folder`, with a value that says when it was taken unless `taken` is null. */
    private fun picture(name: String, folder: String, taken: Long?): String {
        val id = server.file(folder, name, name.toByteArray(), mime = "", thumbnail = ByteArray(900))
        describe(id, name, taken)
        return id
    }

    /* Its details as its current version's bytes have them, as an upload or an editor writes both. */
    private fun describe(id: String, name: String, taken: Long?) {
        val version = server.node(id).version!!
        val content = versionOpen(VersionContext(server.workspace, id, version.id, version.objectId), version.suite, server.keyOf(id),
            base64urlDecode(version.contentKeyEnvelope), null).key
        val value = taken?.let {
            photoSeal(PhotoDetails(PhotoKind.PICTURE, false, PhotoTaken.Local(it, 0), PhotoSpot.None, null, PhotoPair.None, null), content,
                PhotoContext(server.workspace, version.objectId), null)
        }
        server.renameAs(id, name, value?.let { mapOf(photoAttribute() to it) }.orEmpty(), mime = null, modified = "2020-05-01T00:00:00.000Z")
    }

    private fun quick(between: (() -> Unit)? = null) = PhotoKeeper.Pace(rows = 2, values = 1, tell = 1, keep = 1, again = 5, backup = 300_000, between = between)

    private fun keeper(vault: Vault, pace: PhotoKeeper.Pace = quick()) = PhotoKeeper(server.workspace, vault, pace).also {
        vault.begin(it)
        it.start(scope)
    }

    private fun photos(keeper: PhotoKeeper) = keeper.index?.let { index ->
        photoTimeline(listOf(PhotoSpace(index, false)), emptyList()).let { it.photos(0u, it.count()) }
    }

    private fun ids(keeper: PhotoKeeper) = photos(keeper)?.map { it.id }

    private fun <T> eventually(wanted: (T) -> Boolean, look: () -> T): T {
        repeat(1_000) {
            look().let { if (wanted(it)) return it }
            Thread.sleep(5)
        }
        return look()
    }

    /* Has `wanted`, at the latest after some seconds. */
    private fun settles(keeper: PhotoKeeper, vararg wanted: String) = assertEquals(wanted.toList(), eventually({ it == wanted.toList() }) { ids(keeper) })

    private fun keptBytes(): ByteArray = eventually({ it != null }) { kept.takeIf { it.exists() }?.readBytes() }!!

    /* A start before this one, that kept its photos. */
    private fun lastStart(vararg wanted: String): Vault {
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, *wanted)
        // As the app does when it leaves the screen: what was kept meanwhile may have had fewer.
        runBlocking { keeper.keepNow() }
        keptBytes()
        vault.closePhotos()
        return vault
    }

    @Test
    fun thePhotosOfTheTreeAreThereByTheDayTheyWereTakenAndNothingElseIs() {
        val old = picture("old.jpg", a, noon - 9 * day)
        val new = picture("new.jpg", b, noon)
        val middle = picture("middle.jpg", a, noon - day)
        server.file(a, "notes.txt", "1".toByteArray())
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, new, middle, old)
        val photos = eventually({ found -> found!!.all { it.dated } }) { photos(keeper) }!!
        assertTrue(photos.toString(), photos.all { it.dated && it.thumbnail && !it.video })
        assertEquals(server.node(new).version!!.id, photos.first().versionId)
    }

    /* A file whose value says nothing of the day stands at its own date, never at when its row last changed (a move). */
    @Test
    fun aPhotoWithoutADayStandsAtTheFilesOwn() {
        // A camera's own format: a photo without a date too.
        val raw = picture("DSC_1.nef", a, null)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, raw)
        val photo = photos(keeper)!!.single()
        assertFalse(photo.dated)
        assertEquals(1_588_291_200_000L, photo.clock)
    }

    @Test
    fun whatChangesElsewhereComesAndGoesWithTheNextSync() {
        val one = picture("one.jpg", a, noon)
        val two = picture("two.jpg", a, noon - day)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one, two)

        val three = picture("three.jpg", b, noon + day)
        server.trash(two)
        vault.sync()
        settles(keeper, three, one)

        // Another picture in its place, of another day.
        server.newVersion(one, "again".toByteArray(), thumbnail = ByteArray(900))
        describe(one, "one.jpg", noon + 2 * day)
        vault.sync()
        settles(keeper, one, three)

        // The folder into the Trash and back: no row of what is inside changes with it.
        server.trash(a)
        vault.sync()
        settles(keeper, three)
        server.write { server.node(a).also { it.trashedAt = null } }
        vault.sync()
        settles(keeper, one, three)

        // Deleted for good with everything in it; the feed names the folder alone.
        server.bury(a)
        vault.sync()
        settles(keeper, three)
    }

    /*
     * A sync that changes a folder's name reads its row anew. Fails if that counts as news of all of it: every sync that
     * touches a folder would read 50,000 rows again.
     */
    @Test
    fun aFolderWithAnotherNameIsNoNewsOfWhatIsInside() {
        picture("one.jpg", a, noon)
        val vault = start()
        vault.buildCatalogue()
        var woken = 0
        vault.nodes.onOwnRow = vault.photos.news::row
        vault.photos.news.listen { woken++ }
        assertTrue(vault.takePhotoNews(vault.photoLife)!!.all)
        server.rekeyFolderAs(a)
        vault.sync()
        assertFalse("read again whole", vault.takePhotoNews(vault.photoLife)!!.all)
        server.moveAs(a, b)
        vault.sync()
        assertTrue("moved, with what is inside", vault.takePhotoNews(vault.photoLife)!!.all)
        assertTrue(woken >= 2)
    }

    @Test
    fun theNextStartHasThemBeforeTheTreeIsOpen() {
        val one = picture("one.jpg", a, noon)
        lastStart(one)
        val vault = start()
        val keeper = keeper(vault)
        settles(keeper, one)
        assertEquals(CatalogueState.IDLE, vault.catalogueState)
        // Deleted meanwhile: gone once the tree says so, never before.
        server.bury(one)
        vault.buildCatalogue()
        settles(keeper)
    }

    /* A tree that stops answering halfway through a walk has named only some of them: the rest aren't gone. */
    @Test
    fun aWalkBrokenOffTakesNothingAway() {
        val all = (0 until 6).map { picture("$it.jpg", a, noon - it * day) }.toTypedArray()
        lastStart(*all)
        val vault = start()
        server.bury(all[5])
        val walked = CountDownLatch(1)
        // As a key change on this phone leaves the catalogue while it goes on.
        val keeper = keeper(vault, quick { if (walked.count > 0) vault.catalogueState = CatalogueState.IDLE; walked.countDown() })
        vault.buildCatalogue()
        assertTrue(walked.await(10, TimeUnit.SECONDS))
        Thread.sleep(80)
        assertEquals(all.toList(), ids(keeper))
        // It goes on: looked through again, and what isn't there goes.
        vault.catalogueState = CatalogueState.READY
        settles(keeper, *all.copyOf(5).requireNoNulls())
    }

    /* A disk that doesn't answer is no empty index: written over, everything is read anew. A folder in the file's place stands for it. */
    @Test
    fun aKeptIndexThatCantBeReadJustNowIsTriedAgainAndNeverReplaced() {
        val one = picture("one.jpg", a, noon)
        lastStart(one)
        val was = kept.readBytes()
        val aside = File(kept.parentFile, "aside")
        assertTrue(kept.renameTo(aside) && kept.mkdir())
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        Thread.sleep(80)
        assertNull(keeper.index)
        assertTrue("nothing written there", kept.isDirectory && kept.delete() && aside.renameTo(kept))
        assertArrayEquals(was, kept.readBytes())
        settles(keeper, one)
    }

    /* One that is another account's, or damaged, is none: all of it is read again. */
    @Test
    fun aKeptIndexThatDoesntOpenIsReadAnew() {
        val one = picture("one.jpg", a, noon)
        kept.parentFile!!.mkdirs()
        kept.writeBytes(ByteArray(500) { 7 })
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
    }

    /* What the keeper had in hand as the account left the phone is never written behind the wipe, by it or by another vault of that session. */
    @Test
    fun nothingIsWrittenOnceTheAccountLeft() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        val (_, file) = vault.openPhotoIndex(server.workspace)
        assertTrue(file.keep(byteArrayOf(1)))
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        AccountStore.of(context).wipe()
        assertFalse(kept.exists())
        assertFalse(file.keep(byteArrayOf(1)))
        assertThrows(com.hushos.app.data.drive.NotAuthenticated::class.java) { vault.openPhotoIndex(server.workspace) }
        keeper.hear()
        Thread.sleep(80)
        assertFalse(kept.exists())
    }

    /* The server refuses the drive: its photos go from the screen and from the disk, and none is written from what was out. */
    @Test
    fun aRefusedDrivesPhotosGo() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        keptBytes()
        val (_, file) = vault.openPhotoIndex(server.workspace)
        val other = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.lastOrNull() == "changes") 404 to JSONObject().put("code", "not-found").put("message", "Gone.") else other(method, path, query, body)
        }
        assertNotNull(runCatching { vault.sync() }.exceptionOrNull())
        assertFalse(kept.exists())
        settles(keeper)
        assertFalse(file.keep(byteArrayOf(1)))
        assertFalse(kept.exists())
    }

    /* The disk doesn't let go of the index just then. Fails if the drive's own copy goes without it: nothing would try again. */
    @Test
    fun aRefusedDriveWhoseIndexDidntGoIsOwedWhole() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        keptBytes()
        keeper.stop()
        val folder = kept.parentFile!!
        val copy = { Mirror.shared(context).document("workspace:${server.userId}") }
        val other = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.lastOrNull() == "changes") 404 to JSONObject().put("code", "not-found").put("message", "Gone.") else other(method, path, query, body)
        }
        assertTrue(folder.setWritable(false))
        try {
            assertNotNull(runCatching { vault.sync() }.exceptionOrNull())
            assertTrue(kept.exists())
            assertNotNull(copy())
        } finally {
            folder.setWritable(true)
        }
        assertNotNull(runCatching { vault.sync() }.exceptionOrNull())
        assertFalse(kept.exists())
        assertNull(copy())
    }

    @Test
    fun photosAreKeptOnlyWhereTheServerHasThemSwitchedOn() {
        val one = picture("one.jpg", a, noon)
        on = false
        val vault = start()
        vault.buildCatalogue()
        vault.keepPhotos(scope)
        assertNull(vault.photoKeeper)
        on = true
        vault.keepPhotos(scope)
        settles(vault.photoKeeper!!, one)
        keptBytes()
        vault.closePhotos()

        // The next start, with no answer: as it said last.
        on = null
        val second = start()
        assertNotNull(second.loadSavedWorkspace())
        assertTrue(runCatching { second.keepPhotos(scope) }.isFailure)
        settles(second.photoKeeper!!, one)

        // Switched off: nothing of them stays.
        on = false
        second.keepPhotos(scope)
        assertNull(second.photoKeeper)
        assertFalse(kept.exists())
    }

    /* A picture without a day of its own is a photo where another of the account's phones backs up to, at any depth. */
    @Test
    fun aPlainPictureCountsInAFolderAnotherPhoneBacksUpTo() {
        val inside = server.folder(a, "2026")
        val plain = picture("screen.png", inside, null)
        picture("other.png", b, null)
        val begun = backupRecordRead(BackupRow.Missing, null, UUID.randomUUID().toString())
            .change(listOf(BackupChange.Start(UUID.randomUUID().toString()), BackupChange.Device("Tablet", listOf(BackupPlace(server.workspace, a)))))
        record = base64urlEncode(documentSeal(DocumentContext(server.workspace, "backup", 1uL), server.workspaceKey, begun.document!!))
        val vault = start()
        vault.backup.deviceId = UUID.randomUUID().toString()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, plain)
        vault.closePhotos()

        // The next start knows the folders before the record is read, or the picture would go and come again.
        recordDown = true
        val second = start()
        second.buildCatalogue()
        assertEquals(listOf(true), second.photoRows(listOf(plain), second.photoLife)!!.rows.map { it.backedUp })
    }
}
