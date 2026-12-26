package com.hushos.app.data.photos

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.KeptRows
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.keptBy
import com.hushos.app.data.drive.openFromDevice
import com.hushos.app.data.drive.sync
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.photos.PhotoPictures
import com.hushos.app.ui.photos.PhotosHolder
import com.hushos.app.ui.photos.PhotosNow
import com.hushos.core.BackupChange
import com.hushos.core.BackupPlace
import com.hushos.core.BackupRow
import com.hushos.core.DocumentContext
import com.hushos.core.PhotoContext
import com.hushos.core.PhotoDetails
import com.hushos.core.PhotoDue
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
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Collections
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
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

    /* What the disk has. */
    private fun kept(): ByteArray? = Mirror.shared(context).photoIndex(server.workspace)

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
    private fun describe(id: String, name: String, taken: Long?, modified: String = "2020-05-01T00:00:00.000Z") {
        val version = server.node(id).version!!
        val content = versionOpen(VersionContext(server.workspace, id, version.id, version.objectId), version.suite, server.keyOf(id),
            base64urlDecode(version.contentKeyEnvelope), null).key
        val value = taken?.let {
            photoSeal(PhotoDetails(PhotoKind.PICTURE, false, PhotoTaken.Local(it, 0), PhotoSpot.None, null, PhotoPair.None, null), content,
                PhotoContext(server.workspace, version.objectId), null)
        }
        server.renameAs(id, name, value?.let { mapOf(photoAttribute() to it) }.orEmpty(), mime = null, modified = modified)
    }

    private fun quick(listed: (() -> Unit)? = null, between: (() -> Unit)? = null) =
        PhotoKeeper.Pace(rows = 2, values = 1, tell = 1, keep = 1, again = 5, backup = 300_000, between = between, listed = listed)

    private fun keeper(vault: Vault, pace: PhotoKeeper.Pace = quick()) = PhotoKeeper(server.workspace, vault, pace).also {
        // As a start finds it where the server had them switched on.
        vault.photosAreOn()
        vault.begin(it)
        it.start(scope)
    }

    private fun Vault.photosAreOn() = mirror.putPhotos(true, "photos-on:${server.userId}")

    /* From now on the server refuses the drive. */
    private fun refuse() {
        val other = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.lastOrNull() == "changes") 404 to JSONObject().put("code", "not-found").put("message", "Gone.") else other(method, path, query, body)
        }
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

    /* Another device of the account backs up to A. */
    private fun tabletBacksUp() {
        val begun = backupRecordRead(BackupRow.Missing, null, UUID.randomUUID().toString())
            .change(listOf(BackupChange.Start(UUID.randomUUID().toString()), BackupChange.Device("Tablet", listOf(BackupPlace(server.workspace, a)))))
        record = base64urlEncode(documentSeal(DocumentContext(server.workspace, "backup", 1uL), server.workspaceKey, begun.document!!))
    }

    private fun foldersKept(): String? = Mirror.shared(context).document(Mirror.photoFoldersKey(server.userId))

    private fun keptBytes(): ByteArray = eventually({ it != null }) { kept() }!!

    /* By a connection of its own, as another part of the app has. */
    private fun onDisk(vararg sql: String) =
        SQLiteDatabase.openDatabase(context.getDatabasePath("mirror.db").path, null, SQLiteDatabase.OPEN_READWRITE).use { db -> sql.forEach(db::execSQL) }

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
        val book = vault.openPhotoIndex(server.workspace)
        var woken = 0
        vault.nodes.onOwnRow = vault.photos.news::row
        vault.photos.news.listen { woken++ }
        assertTrue(vault.takePhotoNews(book, null)!!.all)
        server.rekeyFolderAs(a)
        vault.sync()
        assertFalse("read again whole", vault.takePhotoNews(book, null)!!.all)
        server.moveAs(a, b)
        vault.sync()
        assertTrue("moved, with what is inside", vault.takePhotoNews(book, null)!!.all)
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

    /*
     * A tree that stops answering halfway through a walk, or lacks some of it by then, has named only some of them: the rest
     * aren't gone.
     */
    private fun walkBrokenOff(stop: (Vault) -> Unit, goOn: (Vault) -> Unit) {
        val all = (0 until 6).map { picture("$it.jpg", a, noon - it * day) }.toTypedArray()
        lastStart(*all)
        val vault = start()
        server.bury(all[5])
        val walked = CountDownLatch(1)
        val keeper = keeper(vault, quick { if (walked.count > 0) stop(vault); walked.countDown() })
        vault.buildCatalogue()
        assertTrue(walked.await(10, TimeUnit.SECONDS))
        Thread.sleep(80)
        assertEquals(all.toList(), ids(keeper))
        // It goes on: looked through again, and what isn't there goes.
        goOn(vault)
        settles(keeper, *all.copyOf(5).requireNoNulls())
    }

    // As a key change on this phone leaves the catalogue while it goes on, and as a refill that didn't end does.
    @Test
    fun aWalkBrokenOffTakesNothingAway() = walkBrokenOff({ it.catalogueState = CatalogueState.IDLE }) { it.catalogueState = CatalogueState.READY }

    @Test
    fun aWalkOfATreeThatLacksSomeTakesNothingAway() = walkBrokenOff({ it.catalogueWhole = false }) { it.catalogueWhole = true }

    /* The tree is let go of (a key change here) just as its files are listed: none were named, and none of them is gone. */
    @Test
    fun aTreeEmptiedAsItIsListedTakesNothingAway() {
        val all = (0 until 3).map { picture("$it.jpg", a, noon - it * day) }.toTypedArray()
        lastStart(*all)
        val vault = start()
        vault.buildCatalogue()
        val walked = CountDownLatch(1)
        vault.nodes.forgetWorkspace(server.workspace)
        vault.catalogueChildren.clear()
        val keeper = keeper(vault, quick(listed = { if (walked.count > 0) vault.catalogueState = CatalogueState.IDLE; walked.countDown() }))
        assertTrue(walked.await(10, TimeUnit.SECONDS))
        Thread.sleep(80)
        assertEquals(all.toList(), ids(keeper))
    }

    /*
     * A row was dropped to be read again (its key changed) as the walk came by: its photo stays. The walk hasn't ended with that, so
     * what is gone from the drive goes with another one once the row is there, which only says something of itself.
     */
    @Test
    fun aRowOnItsWayBackInKeepsItsPhoto() {
        val all = (0 until 4).map { picture("$it.jpg", a, noon - it * day) }.toTypedArray()
        lastStart(*all)
        server.bury(all[3])
        val vault = start()
        vault.buildCatalogue()
        val row = vault.nodes.row(server.workspace, all[1])!!
        val key = vault.nodes.key(server.workspace, all[1])!!
        vault.forget(server.workspace, all[1])
        val keeper = keeper(vault)
        Thread.sleep(150)
        assertEquals(all.toList(), ids(keeper))
        vault.nodes.put(row, key)
        settles(keeper, all[0], all[1], all[2])
    }

    /* The disk fails once what changed was asked for: nobody else says it again. Fails if the photos stay away after it. */
    @Test
    fun whatChangedIsAskedForAgainAfterTheDiskFailed() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        vault.buildCatalogue()
        val change = { sql: String -> Mirror.shared(context).write { it.execSQL(sql) } }
        val failed = CountDownLatch(1)
        val keeper = keeper(vault, quick(listed = { if (failed.count > 0) change("ALTER TABLE documents RENAME TO away"); failed.countDown() }))
        assertTrue(failed.await(10, TimeUnit.SECONDS))
        Thread.sleep(80)
        assertEquals(emptyList<String>(), ids(keeper))
        change("ALTER TABLE away RENAME TO documents")
        settles(keeper, one)
    }

    /*
     * What the feed brought couldn't be read back to be filed (gone wrong on the disk, or another part of the app wrote there): the
     * photo is waited for, not gone, and the next sync goes on with everything.
     */
    @Test
    fun aRowThatCouldntBeReadBackKeepsItsPhoto() {
        val one = picture("one.jpg", a, noon)
        val two = picture("two.jpg", a, noon + day)
        lastStart(two, one)
        onDisk("DELETE FROM nodes WHERE id = '$one'", "CREATE TRIGGER broken AFTER INSERT ON nodes WHEN NEW.id = '$one' BEGIN UPDATE nodes SET json = '{' WHERE id = NEW.id; END")
        val vault = start()
        vault.syncInFull = 0
        vault.buildCatalogue()
        describe(one, "one.jpg", noon)
        vault.sync()
        assertEquals(setOf(one), vault.rowsMissed.keys.toSet())
        val keeper = keeper(vault)
        Thread.sleep(200)
        assertEquals(listOf(two, one), ids(keeper))
        onDisk("DROP TRIGGER broken")
        val three = picture("three.jpg", a, noon + 2 * day)
        vault.sync()
        settles(keeper, three, two, one)
    }

    /* The same in the middle of the first walk, which ends there: once the row is there, the photos it hadn't come to are looked for too. */
    @Test
    fun aWalkARowBrokeOffIsWalkedAgain() {
        val all = List(6) { picture("$it.jpg", a, noon - it * day) }
        val vault = start()
        vault.syncInFull = 0
        vault.buildCatalogue()
        onDisk("CREATE TRIGGER broken AFTER INSERT ON nodes WHEN NEW.id = '${all[0]}' BEGIN UPDATE nodes SET json = '{' WHERE id = NEW.id; END")
        val broke = CountDownLatch(1)
        val keeper = keeper(vault, quick {
            if (broke.count > 0) {
                describe(all[0], "0.jpg", noon)
                vault.sync()
                broke.countDown()
            }
        })
        assertTrue(broke.await(10, TimeUnit.SECONDS))
        assertEquals(setOf(all[0]), vault.rowsMissed.keys.toSet())
        Thread.sleep(100)
        onDisk("DROP TRIGGER broken")
        vault.sync()
        settles(keeper, *all.toTypedArray())
    }

    /* A photo's envelopes can't be read back just now, nor asked for: it is read later, and not taken for one that doesn't open, without a day for good. */
    @Test
    fun aPhotoWhoseEnvelopesCantBeReadJustNowGetsItsDayLater() {
        val one = picture("one.jpg", a, noon)
        val two = picture("two.jpg", a, noon - day)
        val vault = start()
        vault.buildCatalogue()
        onDisk("CREATE TABLE aside AS SELECT * FROM nodes", "UPDATE nodes SET json = '{' WHERE id = '$one'")
        server.beforeAnswer = { _, _ -> throw java.io.IOException("dropped") }
        val keeper = keeper(vault)
        Thread.sleep(200)
        server.beforeAnswer = null
        onDisk("UPDATE nodes SET json = (SELECT json FROM aside WHERE aside.id = nodes.id)")
        val three = picture("three.jpg", a, noon + day)
        vault.sync()
        settles(keeper, three, one, two)
    }

    /* A turn's photos are read from the disk together. Fails if each is read for itself: a first start would read a large drive once a photo. */
    @Test
    fun theValuesOfManyAreReadBackInOneGo() {
        val all = listOf("one.jpg", "two.jpg", "three.jpg").map { picture(it, a, noon) }
        val vault = start()
        vault.photosAreOn()
        vault.buildCatalogue()
        val asked = ArrayList<Int>()
        val counted = object : KeptRows {
            override fun kept(workspaceId: String, ids: Collection<String>) = vault.mirror.unbound.kept(workspaceId, ids).also { asked.add(ids.size) }
        }
        for (id in all) vault.nodes.row(server.workspace, id)!!.let { vault.nodes.replace(it, it.copy(node = it.node.keptBy(counted))) }
        val found = vault.photoValues(all.mapIndexed { at, id -> PhotoDue(id, at.toULong()) }, vault.openPhotoIndex(server.workspace))!!
        assertEquals(all.map { server.record(it).attributes[photoAttribute()] }, found.values.map { it.value })
        assertEquals(listOf(3), asked)
    }

    /* The newest can't be read back, and nothing changes in the drive: the older ones get their day all the same, and it gets its own once the disk answers. */
    @Test
    fun aPhotoThatCantBeReadBackHoldsUpNoOther() {
        val one = picture("one.jpg", a, noon)
        val two = picture("two.jpg", a, noon - day)
        // Asked for first.
        describe(one, "one.jpg", noon, modified = "2021-05-01T00:00:00.000Z")
        val vault = start()
        vault.buildCatalogue()
        onDisk("CREATE TABLE aside AS SELECT * FROM nodes", "UPDATE nodes SET json = '{' WHERE id = '$one'")
        val keeper = keeper(vault)
        settles(keeper, two)
        Thread.sleep(80)
        assertEquals(listOf(two), ids(keeper))
        onDisk("UPDATE nodes SET json = (SELECT json FROM aside WHERE aside.id = nodes.id)")
        settles(keeper, one, two)
        assertTrue(photos(keeper)!!.all { it.dated })
    }

    /* A disk that doesn't answer is no empty index: written over, everything is read anew. */
    @Test
    fun aKeptIndexThatCantBeReadJustNowIsTriedAgainAndNeverReplaced() {
        val one = picture("one.jpg", a, noon)
        lastStart(one)
        val was = kept()
        val change = { sql: String -> Mirror.shared(context).write { it.execSQL(sql) } }
        change("ALTER TABLE photo_index RENAME COLUMN bytes TO away")
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        Thread.sleep(80)
        assertNull(keeper.index)
        change("ALTER TABLE photo_index RENAME COLUMN away TO bytes")
        assertArrayEquals(was, kept())
        settles(keeper, one)
    }

    /* One that is another account's, or damaged, is none: all of it is read again. */
    @Test
    fun aKeptIndexThatDoesntOpenIsReadAnew() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        vault.photosAreOn()
        assertTrue(vault.keepPhotoIndex(vault.openPhotoIndex(server.workspace), ByteArray(500) { 7 }))
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
    }

    /* Larger than a part, and smaller after that: read back as it was written. */
    @Test
    fun theWholeIndexComesBack() {
        val vault = start()
        vault.photosAreOn()
        val book = vault.openPhotoIndex(server.workspace)
        for (size in listOf(2_500_000, 1_000_000, 7)) {
            val sealed = ByteArray(size) { (it / 1_000 + it).toByte() }
            assertTrue(vault.keepPhotoIndex(book, sealed))
            assertArrayEquals(sealed, kept())
        }
    }

    /*
     * The index is written while the account leaves the phone, the drive is refused by any vault, or Photos is switched off.
     * Fails if it is kept all the same: it would stay on a phone somebody signed out of, or be drawn from at the next start.
     */
    private fun writtenTooLate(leaves: ByteArray? = null, meanwhile: (Vault) -> Unit) {
        val vault = start()
        vault.photosAreOn()
        val book = vault.openPhotoIndex(server.workspace)
        assertTrue(vault.keepPhotoIndex(book, byteArrayOf(1)))
        meanwhile(vault)
        assertFalse(vault.keepPhotoIndex(book, byteArrayOf(2)))
        assertArrayEquals(leaves, kept())
    }

    @Test
    fun nothingIsWrittenOnceTheAccountLeft() = writtenTooLate { AccountStore.of(context).wipe() }

    // It leaves what there is to the next session.
    @Test
    fun nothingIsWrittenOnceTheSessionEnded() = writtenTooLate(byteArrayOf(1)) { it.close() }

    @Test
    fun nothingIsWrittenOnceTheDriveWasRefused() = writtenTooLate {
        refuse()
        assertNotNull(runCatching { start().buildCatalogue() }.exceptionOrNull())
    }

    @Test
    fun nothingIsWrittenOncePhotosAreOff() = writtenTooLate { on = false; it.keepPhotos(scope) }

    /* Backed up already but for its last step: that is the backup's, and Photos being off says nothing of it. */
    @Test
    fun aPhotoThatWaitsForItsLastStepStaysWhenPhotosAreOff() {
        lastStart(picture("one.jpg", a, noon))
        val vault = start()
        val list = PhotoList(context, vault.mirror, server.userId)
        list.wait(BackupSent("upload", server.workspace, a, Copy("node", "version"), listOf("etag"), null, "sealed"))
        on = false
        vault.keepPhotos(scope)
        assertNull(kept())
        assertEquals(listOf("upload"), list.waiting().map { it.uploadId })
    }

    /* The server's answer comes after another account signed in here. Fails if "off" takes that account's index with it. */
    @Test
    fun anAnswerToAnAccountThatLeftTouchesNothingOfTheNext() {
        val vault = start()
        assertNotNull(vault.loadSavedWorkspace() ?: vault.workspaceId)
        AccountStore.of(context).wipe()
        val session = Shared.Session(server.origin, server.token, server.userId, "me@example.org")
        Shared.writeSession(context, session)
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        val next = start()
        next.photosAreOn()
        assertTrue(next.keepPhotoIndex(next.openPhotoIndex(server.workspace), byteArrayOf(1)))
        on = false
        assertTrue(runCatching { vault.keepPhotos(scope) }.isFailure)
        assertArrayEquals(byteArrayOf(1), kept())
    }

    /* The session ended, whoever closed its vault: the photos leave memory, and nothing begins to keep them again. */
    @Test
    fun anEndedVaultLetsGoOfThePhotosAndLeavesTheDiskAlone() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        keptBytes()
        vault.close()
        assertNull(eventually({ it == null }) { keeper.index })
        assertNull(vault.photoKeeper)
        assertNotNull(kept())
        assertTrue(runCatching { vault.keepPhotos(scope) }.isFailure)
        assertNull(vault.photoKeeper)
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
        refuse()
        assertNotNull(runCatching { vault.sync() }.exceptionOrNull())
        assertNull(kept())
        settles(keeper)
        Thread.sleep(80)
        assertNull(kept())
    }

    /* The same on the page. Fails if a drive's photos stay on the screen once the server refused it. */
    @Test
    fun aRefusedDrivesPhotosArentDrawnAnyMore() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        vault.photosAreOn()
        vault.buildCatalogue()
        val main = Dispatchers.Default.limitedParallelism(1)
        val page = PhotosHolder(context, CoroutineScope(scope.coroutineContext + main))
        runBlocking(main) { page.follow(vault) }
        val drawn = eventually({ it == listOf(one) }) {
            runBlocking(main) {
                page.keeper?.let { page.draw(it, ZoneOffset.UTC) }
                page.drawn = page.now
                page.drawn?.ids(0, 9)
            }
        }
        assertEquals(listOf(one), drawn)
        refuse()
        assertNotNull(runCatching { vault.sync() }.exceptionOrNull())
        assertNull(eventually({ it == null }) { page.drawn })
        assertEquals(0, page.now?.count ?: 0)
    }

    /*
     * The size chosen last stays, and only for its account. Fails if an earlier choice is written after a later one, or if one made
     * as the account leaves is there for the next.
     */
    @Test
    fun theSizeChosenLastStaysUntilTheAccountLeaves() {
        val vault = start()
        val main = Dispatchers.Default.limitedParallelism(1)
        val writes = SupervisorJob()
        fun written() = runBlocking { writes.children.forEach { it.join() } }
        val page = PhotosHolder(context, CoroutineScope(writes + main)).also { it.pictures.vault = { vault } }
        val file = File(context.filesDir, PhotoSize.FILE)
        repeat(100) { runBlocking(main) { PhotoSize.entries.forEach(page::show) } }
        written()
        assertEquals(PhotoSize.entries.last(), PhotoSize.kept(context.filesDir))
        AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { Mirror.shared(context).clear() }.wipe()
        assertFalse(file.exists())
        runBlocking(main) { page.show(PhotoSize.TWO) }
        written()
        assertFalse(file.exists())
    }

    /*
     * Changes that come faster than a phone draws, as in a first look through a large drive. Fails if a drawing under way is thrown
     * away for the next, so nothing new shows until the changes end, or if one is made for every change.
     */
    @Test
    fun aDrawingUnderWayIsShownWhileMoreComesAndThenTheNewestOnce() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        vault.buildCatalogue()
        val keeper = keeper(vault)
        settles(keeper, one)
        val main = Dispatchers.Default.limitedParallelism(1)
        val (drawings, zones) = Semaphore(0) to Collections.synchronizedList(ArrayList<ZoneId>())
        val page = PhotosHolder(context, CoroutineScope(scope.coroutineContext + main)) { index, zone, looked ->
            zones += zone
            assertTrue(drawings.tryAcquire(10, TimeUnit.SECONDS))
            PhotosNow.of(index, zone, looked)
        }
        runBlocking(main) { page.follow(vault) }
        assertNotNull(eventually({ it != null }) { page.keeper })
        val hours = (0..3).map { ZoneOffset.ofHours(it) }
        // As the page asks: each change ends the wait for the last.
        fun ask(zone: ZoneId) = runBlocking(main) { scope.launch(main) { page.draw(keeper, zone) } }
        var asking = ask(hours[0])
        assertEquals(listOf<ZoneId>(hours[0]), eventually({ it.size == 1 }) { zones.toList() })
        for (hour in hours.drop(1)) { asking.cancel(); asking = ask(hour) }
        drawings.release()
        assertEquals("shown, though more came", listOf(one), eventually({ it == listOf(one) }) { page.now?.ids(0, 9) })
        drawings.release(9)
        runBlocking { asking.join() }
        assertEquals("the newest, once", listOf<ZoneId>(hours[0], hours[3]), zones.toList())
    }

    /*
     * The page while the first photo couldn't be read just now and the next waits its turn. Fails if it says there are no photos
     * then, or never, once that one can't be read either.
     */
    @Test
    fun nobodyIsToldTheyHaveNoPhotosWhileOneWaitsToBeRead() {
        picture("drawing.png", a, null)
        val some = listOf(picture("one.jpg", a, noon), picture("two.jpg", a, noon))
        val vault = start()
        vault.buildCatalogue()
        for (photo in some) onDisk("UPDATE nodes SET json = '{' WHERE id = '$photo'")
        val reads = Semaphore(1)
        val keeper = keeper(vault, PhotoKeeper.Pace(rows = 2, values = 1, tell = 0, keep = 60_000, again = 60_000, asked = { reads.tryAcquire(20, TimeUnit.SECONDS) }))
        val main = Dispatchers.Default.limitedParallelism(1)
        val page = PhotosHolder(context, CoroutineScope(scope.coroutineContext + main))
        fun shows() = runBlocking(main) {
            page.keeper?.let { page.draw(it, ZoneOffset.UTC) }
            page.shows
        }
        runBlocking(main) { page.follow(vault) }
        assertNotNull(eventually({ it != null }) { page.keeper })
        assertTrue(eventually({ it }) { keeper.progress.value?.settled == true })
        assertEquals(2u, keeper.progress.value?.toRead)
        assertEquals(PhotosHolder.Shows.READING, shows())
        reads.release()
        assertEquals(PhotosHolder.Shows.NONE, eventually({ it == PhotosHolder.Shows.NONE }, ::shows))
    }

    /*
     * A photo's row for the page's pictures and for opening it. Fails if one that was replaced opens under its old picture, or if a
     * drive that Files heard refused is still looked into; or if one beside an open photo isn't found with its newer version, or
     * is found in the Trash.
     */
    @Test
    fun aPhotoOpensOnlyAsItWasDrawnAndFromADriveThatStands() {
        val all = (0L..2L).map { picture("$it.jpg", a, noon - it * day) }
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, *all.toTypedArray())
        val drawn = photos(keeper)!!
        fun now(photo: com.hushos.core.Photo) = vault.photo(photo.id, photo.versionId)
        assertEquals(all[0], (now(drawn[0]) as PhotoRowNow.There).item.id)

        server.newVersion(all[1], "again".toByteArray(), thumbnail = ByteArray(900))
        describe(all[1], "1.jpg", noon - day)
        server.trash(all[2])
        vault.sync()
        assertEquals(PhotoRowNow.Gone, now(drawn[1]))
        assertEquals(PhotoRowNow.Gone, now(drawn[2]))
        assertEquals(all[1], (vault.photo(all[1], null) as PhotoRowNow.There).item.id)
        assertEquals(PhotoRowNow.Gone, vault.photo(all[2], null))

        refuse()
        assertNotNull(runCatching { start().buildCatalogue() }.exceptionOrNull())
        assertEquals(CatalogueState.READY, vault.catalogueState)
        assertEquals(PhotoRowNow.Unread, now(drawn[0]))
        assertEquals(PhotoRowNow.Unread, vault.photo(all[0], null))
    }

    /* The start before the tree is built: what this phone kept opens, and not once the drive was refused elsewhere. */
    @Test
    fun aPhotoOpensFromThePhonesOwnCopy() {
        val one = picture("one.jpg", a, noon)
        lastStart(one)
        val vault = start()
        vault.loadSavedWorkspace()
        assertTrue(vault.openFromDevice(a))
        val keeper = keeper(vault)
        settles(keeper, one)
        val drawn = photos(keeper)!!.single()
        assertEquals(one, (vault.photo(drawn.id, drawn.versionId) as? PhotoRowNow.There)?.item?.id)
        refuse()
        assertNotNull(runCatching { start().buildCatalogue() }.exceptionOrNull())
        assertEquals(PhotoRowNow.Unread, vault.photo(drawn.id, drawn.versionId))
    }

    /* Fails if the tab is shown for another server than the one that had it, or is forgotten with a sign-out. */
    @Test
    fun theTabIsRememberedForItsServer() {
        val vault = start()
        val main = Dispatchers.Default.limitedParallelism(1)
        fun page() = PhotosHolder(context, CoroutineScope(scope.coroutineContext + main))
        fun on(server: String) = page().also { it.isOf(server) }.on
        assertFalse(on(server.origin))
        val page = page()
        runBlocking(main) { page.isOf(server.origin); page.follow(vault) }
        assertTrue(eventually({ it }) { page.on && on(server.origin) })
        assertFalse(on("https://other.example"))
        runBlocking(main) { page.leave(vault) }
        AccountStore.of(context).wipe()
        assertTrue(on(server.origin))
    }

    /*
     * A thin month beside a full one: more is just beside the screen than three screens of what is on it. Fails if any of it goes
     * for another that is wanted too, which would be fetched again without end, or if what is far away stays.
     */
    @Test
    fun picturesThatAreWantedStayHoweverManyThereAre() {
        val pictures = PhotoPictures(scope)
        fun photo(n: Int) = com.hushos.core.Photo(0u, id = "$n", versionId = "$n", clock = 0, dated = true, video = false, lengthMs = null, thumbnail = true)
        val all = (0 until 200).map(::photo)
        pictures.show(all.take(2), all.drop(2), 100)
        val slots = all.map(pictures::slot)
        pictures.show(all.take(2), all.drop(2), 100)
        all.zip(slots).forEach { (photo, slot) -> assertTrue(slot === pictures.slot(photo)) }
        pictures.show(listOf(photo(500)), listOf(photo(501)), 100)
        assertFalse(slots[0] === pictures.slot(all[0]))
    }

    /*
     * The Files app hears the refusal while the app's tree is open: it is of a drive that is gone. Fails if its photos are read from that
     * tree again and written back. Served again, the drive is read anew.
     */
    @Test
    fun aTreeFromBeforeARefusalHeardElsewhereBringsNothingBack() {
        val one = picture("one.jpg", a, noon)
        tabletBacksUp()
        val vault = start()
        vault.backup.deviceId = UUID.randomUUID().toString()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        keptBytes()
        assertNotNull(eventually({ it != null }) { foldersKept() })
        val before = vault.openPhotoIndex(server.workspace)
        val served = server.extraRoutes
        refuse()
        assertNotNull(runCatching { start().buildCatalogue() }.exceptionOrNull())
        assertEquals(CatalogueState.READY, vault.catalogueState)
        vault.photos.news.everything()
        settles(keeper)
        Thread.sleep(150)
        assertEquals(emptyList<String>(), ids(keeper))
        assertNull(kept())
        // Nor the folders of its backup, asked for before.
        vault.photos.backedUp = emptySet()
        vault.lookAtBackupFolders(before)
        assertNull(foldersKept())
        server.extraRoutes = served
        vault.sync()
        settles(keeper, one)
    }

    /* The same where the disk held on to the refused drive's copy, so that the next sync finds nothing changed. */
    @Test
    fun aDriveServedAgainAfterARefusalHeardElsewhereHasItsPhotos() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        keptBytes()
        Mirror.shared(context).write { it.execSQL("CREATE TRIGGER held BEFORE DELETE ON photo_index BEGIN SELECT RAISE(ABORT, 'held'); END") }
        val served = server.extraRoutes
        refuse()
        assertNotNull(runCatching { start().buildCatalogue() }.exceptionOrNull())
        Mirror.shared(context).write { it.execSQL("DROP TRIGGER held") }
        server.extraRoutes = served
        val two = picture("two.jpg", a, noon - day)
        vault.sync()
        settles(keeper, one, two)
    }

    /* The keeper began before it was known which drive the account has: the index is of the one the tree is, or nothing in it opens and it is kept as another's. */
    @Test
    fun theIndexIsOfTheDriveTheTreeIs() {
        val one = picture("one.jpg", a, noon)
        val other = UUID.randomUUID().toString()
        val vault = start()
        vault.photosAreOn()
        val keeper = PhotoKeeper(other, vault, quick()).also(vault::begin).also { it.start(scope) }
        assertNotNull(eventually({ it != null }) { keeper.index })
        vault.buildCatalogue()
        settles(keeper, one)
        assertTrue(eventually({ found -> found!!.all { it.dated } }) { photos(keeper) }!!.all { it.dated })
        keptBytes()
        assertNull(Mirror.shared(context).photoIndex(other))
    }

    /*
     * The disk doesn't let go of the refused drive's copy just then. Fails if its photos are drawn again from the index that is
     * still there, if what was asked for before counts as said after, or if the index isn't gone once the disk lets go.
     */
    @Test
    fun aRefusedDrivesPhotosArentReadAgainWhileTheyAreStillThere() {
        val one = picture("one.jpg", a, noon)
        val vault = start()
        val keeper = keeper(vault)
        vault.buildCatalogue()
        settles(keeper, one)
        keptBytes()
        val change = { sql: String -> Mirror.shared(context).write { it.execSQL(sql) } }
        change("CREATE TRIGGER held BEFORE DELETE ON photo_index BEGIN SELECT RAISE(ABORT, 'held'); END")
        refuse()
        val before = vault.mirror.refusals
        assertNotNull(runCatching { vault.sync() }.exceptionOrNull())
        assertTrue(vault.mirror.refusals > before)
        assertNull(eventually({ it == null }) { keeper.index })
        Thread.sleep(80)
        assertNull(keeper.index)
        assertNotNull(kept())
        change("DROP TRIGGER held")
        settles(keeper)
        assertNull(kept())
        assertNull(Mirror.shared(context).document("workspace:${server.userId}"))
    }

    /* `look` while the server is still asked whether it has Photos, by `ask`, after a start that kept one photo. */
    private fun stillAsked(ask: (Vault) -> Unit, look: (Vault) -> List<String>?) {
        val one = picture("one.jpg", a, noon)
        lastStart(one)
        val vault = start()
        assertNotNull(vault.loadSavedWorkspace())
        val answer = CountDownLatch(1)
        val other = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.lastOrNull() == "capabilities") answer.await(20, TimeUnit.SECONDS)
            other(method, path, query, body)
        }
        val asking = Thread { runCatching { ask(vault) } }.apply { start() }
        try {
            assertEquals(listOf(one), eventually({ it == listOf(one) }) { look(vault) })
        } finally {
            answer.countDown()
            asking.join()
        }
    }

    /* The photos are there while the server hasn't answered yet, however long it takes. */
    @Test
    fun whatWasKeptIsThereWhileTheServerIsStillAsked() = stillAsked({ it.keepPhotos(scope) }) { it.photoKeeper?.let(::ids) }

    /* The same on the page, with its tab. Fails if a slow server leaves it empty. */
    @Test
    fun whatWasKeptIsDrawnWhileTheServerIsStillAsked() {
        val main = Dispatchers.Default.limitedParallelism(1)
        val page = PhotosHolder(context, CoroutineScope(scope.coroutineContext + main))
        stillAsked({ runBlocking(main) { page.follow(it) } }) {
            runBlocking(main) {
                page.keeper?.let { page.draw(it, ZoneOffset.UTC) }
                page.now?.ids(0, 9).takeIf { page.on }
            }
        }
    }

    /*
     * The app leaves the screen while the tree is still being gone through, for minutes at 50,000. Fails if what was read by
     * then waits for the end of it: the system may stop the app first.
     */
    @Test
    fun leavingInTheMiddleOfAWalkKeepsWhatWasRead() {
        // Photos by their names alone: what waits for its value isn't counted yet.
        repeat(6) { picture("$it.nef", a, null) }
        val vault = start()
        val (reached, goOn) = CountDownLatch(1) to CountDownLatch(1)
        val pace = PhotoKeeper.Pace(rows = 4, values = 1, tell = 1, keep = 300_000, again = 5, backup = 300_000, between = { reached.countDown(); goOn.await(20, TimeUnit.SECONDS) })
        val keeper = keeper(vault, pace)
        try {
            vault.buildCatalogue()
            assertTrue(reached.await(10, TimeUnit.SECONDS))
            runBlocking { kotlinx.coroutines.withTimeout(5_000) { keeper.keepNow() } }
            assertNotNull(kept())
        } finally {
            goOn.countDown()
        }
    }

    /*
     * The catalogue was built from a drive still being fetched, and another vault of this app (the Files app's) finished that.
     * Fails if it counts as unfinished ever after: no photo would come or go until the app starts anew.
     */
    @Test
    fun aDriveAnotherVaultFinishedFetchingIsWhole() {
        val one = picture("one.jpg", a, noon)
        start().buildCatalogue()
        val vault = start()
        assertNotNull(vault.loadSavedWorkspace())
        vault.mirror.filling(server.workspace)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) throw java.io.IOException("dropped") }
        vault.buildCatalogue()
        assertEquals(CatalogueState.READY, vault.catalogueState)
        assertFalse(vault.catalogueWhole)
        val keeper = keeper(vault)
        server.beforeAnswer = null
        Mirror.shared(context).refilled(server.workspace)
        val two = picture("two.jpg", a, noon + day)
        vault.sync()
        settles(keeper, two, one)
    }

    /*
     * Photos switched off and on again: the first keeper may still be about to ask what changed. Fails if it takes the news the
     * second one needs, whose page then stays empty until the next start.
     */
    @Test
    fun aStoppedKeeperTakesNoNewsFromTheNext() {
        val vault = start()
        vault.buildCatalogue()
        val (first, second) = List(2) { PhotoKeeper(server.workspace, vault).also(vault::begin) }
        val book = vault.openPhotoIndex(server.workspace)
        assertNull(vault.takePhotoNews(book, first))
        assertTrue(vault.takePhotoNews(book, second)!!.all)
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

        // Switched off: nothing of them stays, nor of the folders they went by, asked for before.
        tabletBacksUp()
        second.backup.deviceId = UUID.randomUUID().toString()
        val book = second.openPhotoIndex(server.workspace)
        second.lookAtBackupFolders(book)
        assertNotNull(foldersKept())
        on = false
        second.keepPhotos(scope)
        assertNull(second.photoKeeper)
        assertNull(kept())
        assertNull(foldersKept())
        second.lookAtBackupFolders(book)
        assertNull(foldersKept())
    }

    /* A picture without a day of its own is a photo where another of the account's phones backs up to, at any depth. */
    @Test
    fun aPlainPictureCountsInAFolderAnotherPhoneBacksUpTo() {
        val inside = server.folder(a, "2026")
        val plain = picture("screen.png", inside, null)
        picture("other.png", b, null)
        tabletBacksUp()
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
        assertEquals(listOf(true), second.photoRows(listOf(plain), second.openPhotoIndex(server.workspace))!!.rows.map { it.backedUp })
    }

    /* Another phone begins to back up to a folder: no row changes with it. Fails if its pictures wait for one that does. */
    @Test
    fun aFolderBackedUpToSinceIsHeardOfWithASyncThatBringsNothing() {
        val plain = picture("screen.png", a, null)
        val vault = start()
        vault.backup.deviceId = UUID.randomUUID().toString()
        val asked = CountDownLatch(1)
        val other = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> other(method, path, query, body).also { if (path.lastOrNull() == "backup") asked.countDown() } }
        val keeper = keeper(vault, PhotoKeeper.Pace(rows = 2, values = 1, tell = 1, keep = 1, again = 5, backup = 0))
        vault.buildCatalogue()
        assertTrue(asked.await(10, TimeUnit.SECONDS))
        assertEquals(emptyList<String>(), ids(keeper))
        tabletBacksUp()
        Thread.sleep(80)
        vault.sync()
        settles(keeper, plain)
    }
}
