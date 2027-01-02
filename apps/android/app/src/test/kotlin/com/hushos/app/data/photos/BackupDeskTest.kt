package com.hushos.app.data.photos

import android.net.Uri
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.photos.BackupModel
import com.hushos.core.BackupHold
import com.hushos.core.BackupNow
import com.hushos.core.BackupPlace
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import com.hushos.app.data.drive.StoreUnread
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/* What the backup screens ask for and change (BackupDesk.kt), over the passes that do the sending. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackupDeskTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private lateinit var storage: PickedFolderTest.Storage
    private val tree = DocumentsContract.buildTreeDocumentUri("photos.test", FOLDER)
    private val shares = CopyOnWriteArrayList<JSONObject>()
    private var record: Pair<Int, String>? = null
    /* The record's route gives no answer. */
    private var down = false
    private var refuses = false
    private var state = BackupNow(online = true, costly = false, low = false, asked = false)
    private val choice = BackupChoice(listOf(tree), mobileData = false)
    private val desk get() = BackupDesk(app, ::phone) { launched() }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "backup-desk-test")
        Shared.clearPhotos(app)
        freshMirror()
        Resumable.pause = {}
        storage = Robolectric.buildContentProvider(PickedFolderTest.Storage::class.java).create("photos.test").get()
        storage.entries[FOLDER] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        server.extraRoutes = { method, path, _, body ->
            when {
                path.takeLast(2) == listOf("documents", "backup") -> if (down || refuses && method != "GET") 503 to JSONObject().put("message", "Down.") else {
                    if (method != "GET") record = (record?.first ?: 0) + 1 to body.getString("envelope")
                    200 to JSONObject().put("document", record?.let { JSONObject().put("kind", "backup").put("version", it.first).put("envelope", it.second).put("updatedAt", "") } ?: JSONObject.NULL)
                }
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] in listOf("shares", "links") ->
                    200 to JSONObject().put(path[3], JSONArray(if (path[3] == "shares" && path[2] != server.root) shares.toList() else emptyList<JSONObject>()))
                path.takeLast(2) == listOf("copies", "check") -> 200 to JSONObject().put("results", JSONArray(body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getJSONObject) }
                    .map { JSONObject().put("id", it.getString("id")).put("state", "there").put("placed", true) }))
                else -> null
            }
        }
        device("11111111-0000-4000-8000-000000000001")
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun phone(choice: () -> BackupChoice?) = object : BackupPhone {
        override fun now() = state
        override val mobileData get() = choice()?.mobileData == true
        override val charging = false
        override val hour = 12
        override val room: Long? = null
    }
    private fun device(id: String) = Shared.writeDeviceIdentity(app, Shared.DeviceIdentity(server.userId, "hash", id, ByteArray(32)))
    private fun launched() = Vault(app, DriveApi(Shared.session(app)!!)).also { it.backup.rest = {} }
    private fun take(vararg names: String) {
        for (name in names) storage.entries["$FOLDER/$name.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "photo $name", "photo $name".length.toLong(), 1)
    }
    private fun pass() = PhotoBackup.run(app, ::phone, { launched() })
    private fun there(place: BackupPlace) = launched().also { it.listChildren(server.root) }.listChildren(place.folder).map { it.name }.toSet()
    private fun turnOn(place: BackupPlace = desk.photosFolder(), fromToday: Boolean = false) = place.also {
        assertEquals(BackupSaved.Saved, desk.choose(choice, it, null, desk.question(it, null), fromToday))
    }
    private fun says() = desk.look()!!.found!!.says()

    /* Fails if looking or measuring starts anything, if the folder is made twice, or if a first phone's photos wait for a question. */
    @Test
    fun turnedOnForTheFirstTimeAllOfThemGo() {
        take("one", "two")
        assertNull(desk.look())
        assertEquals(BackupTakes(2, "photo onephoto two".length.toLong()), desk.takes(choice))
        assertNull("nothing chosen by asking", record)
        val place = desk.photosFolder()
        assertEquals(place, desk.photosFolder())
        turnOn(place)
        pass()
        assertEquals(setOf("one.jpg", "two.jpg"), there(place))
        val view = desk.look()!!
        assertEquals(listOf(place, "Photos", BackupAudience.OnlyYou, null), listOf(view.place, view.folder, view.audience, view.asks))
        assertEquals(2, (view.found!!.says() as BackupSays.Done).photos)
        assertEquals(BackupTakes(0, 0), desk.takes(choice, place = place))
    }

    /*
     * Another phone of the same person has backed up. Fails if this one sends a photo it had before without asking, if one taken
     * since waits as well, if "Only new ones" is forgotten or still counted, or if "Back up all" leaves any behind.
     */
    @Test
    fun asWhereItWasBackedUpBeforeTheOlderOnesAreAskedAbout() {
        take("one")
        val place = turnOn()
        pass()
        Shared.clearPhotos(app)
        device("22222222-0000-4000-8000-000000000002")
        freshMirror()
        take("two", "three")
        turnOn(place)
        take("four")
        pass()
        assertEquals(setOf("one.jpg", "four.jpg"), there(place))
        assertEquals(BackupSays.Older(2), says())
        desk.older(desk.look()!!, all = false)
        assertEquals("at once", 2, (says() as BackupSays.Done).photos)
        pass()
        assertEquals(setOf("one.jpg", "four.jpg"), there(place))
        assertEquals(2, (says() as BackupSays.Done).photos)
        // Another folder: they are asked about anew.
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        turnOn(other)
        pass()
        // What is in My files anywhere counts as there.
        assertEquals(emptySet<String>() to BackupSays.Older(2), there(other) to says())
        desk.older(desk.look()!!, all = true)
        assertTrue("asked twice", says() !is BackupSays.Older)
        pass()
        assertEquals(setOf("two.jpg", "three.jpg"), there(other))
        assertEquals(4, (says() as BackupSays.Done).photos)
    }

    /*
     * Two choices at once, as where the page is left and opened again while the first waits for its answer. Fails if the later one
     * comes to be without its list: what was left out would go up.
     */
    @Test
    fun oneChoiceWaitsForTheOther() {
        take("one")
        val (first, other) = desk.photosFolder() to BackupPlace(server.workspace, server.folder(server.root, "Other"))
        var second: Thread? = null
        server.beforeAnswer = { _, path ->
            if (path.endsWith("documents/backup") && second == null) {
                second = kotlin.concurrent.thread { desk.choose(choice, other, null, null, fromToday = true) }
                // Long enough for it to write its list down, if it didn't wait.
                Thread.sleep(500)
            }
        }
        assertEquals(BackupSaved.Saved, desk.choose(choice, first, null, null, fromToday = true))
        second!!.join()
        val vault = launched()
        assertEquals(listOf(other), vault.backup.lastPlaces())
        assertEquals(listOf(true), PhotoList(app, vault.mirror, server.userId).older(PhotoTarget(other.space, other.folder, open = false)).values.toList())
    }

    /*
     * Backup is turned off while another folder waits for its answer: before the record was written, and as it is. Fails if the
     * answer turns it on again, or if the record goes on naming this phone. And the same person signs out and in again
     * meanwhile: nothing is on for that session, which chose nothing.
     */
    @Test
    fun aLateAnswerTurnsNothingOn() {
        take("one")
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        fun meanwhile(method: String, what: () -> Unit) {
            val first = java.util.concurrent.atomic.AtomicBoolean(true)
            server.beforeAnswer = { how, path -> if (how == method && path.endsWith("documents/backup") && first.getAndSet(false)) what() }
        }
        for (method in listOf("GET", "PUT")) {
            turnOn()
            var off: Thread? = null
            meanwhile(method) {
                off = kotlin.concurrent.thread { desk.turnOff() }
                for (wait in 0 until 500) if (Shared.photoBackup(app, server.userId) != null) Thread.sleep(10)
            }
            assertEquals(method, BackupSaved.Off, desk.choose(choice, other, null, null, fromToday = false))
            off!!.join()
            assertNull(method, desk.look())
            pass()
            assertEquals(method, emptyList<BackupPlace>() to emptySet<String>(), launched().backup.places() to there(other))
        }
        meanwhile("PUT") {
            AccountStore.of(app).wipe()
            FamilyFixture.signIn(server, "backup-desk-test")
        }
        assertThrows(Exception::class.java) { desk.choose(choice, other, null, null, fromToday = false) }
        assertNull("signed in again", Shared.photoBackup(app, server.userId))
    }

    /*
     * A second phone. Fails if it is offered a folder of its own beside the first one's, one that was thrown away, or if asking makes
     * one; or if it isn't told which other phone uses it.
     */
    @Test
    fun theOtherPhonesFolderIsOffered() {
        assertEquals(BackupGoal("Photos"), desk.suggested())
        assertEquals(emptyList<String>(), launched().also { it.buildCatalogue() }.listChildren(server.root).filter { it.isFolder }.map { it.name })
        val place = turnOn(BackupPlace(server.workspace, server.folder(server.root, "Summer")))
        assertEquals("its own", emptyMap<String, List<String>>(), desk.others())
        Shared.clearPhotos(app)
        device("22222222-0000-4000-8000-000000000002")
        freshMirror()
        assertEquals(listOf("Summer", place, null, false), desk.suggested().let { listOf(it.name, it.place, it.question, it.unknown) })
        assertEquals(setOf(place.folder), desk.others().keys.map { it.folder }.toSet())
        launched().also { it.buildCatalogue() }.trash(place.folder)
        assertEquals(BackupGoal("Photos"), desk.suggested())
    }

    /*
     * "Backed up" is said again after a pass once Videos is turned on or a folder is picked. Less to back up, and mobile
     * data, leave it as it is.
     */
    @Test
    fun moreToBackUpIsNotBackedUpYet() {
        take("one")
        turnOn()
        pass()
        assertTrue("${says()}", says() is BackupSays.Done)
        desk.change { it.copy(mobileData = !it.mobileData, videos = false) }
        assertTrue("less", says() is BackupSays.Done)
        desk.change { it.copy(videos = true) }
        assertEquals(BackupSays.Going(1, 1), says())
        pass()
        assertTrue("${says()}", says() is BackupSays.Done)
        // It was on the list before, and all in it is there: only a look can tell that nothing came since.
        desk.change { it.without(tree).with(tree) }
        assertTrue("nothing more", says() is BackupSays.Done)
        desk.change { it.without(tree) }
        desk.change { it.with(tree) }
        assertEquals(BackupSays.Going(1, 1), says())
    }

    /* Fails if "Today" sends or counts a photo from before. */
    @Test
    fun fromTodayOnlyWhatComes() {
        take("one", "two")
        val place = turnOn(fromToday = true)
        assertEquals("before anything went", 0, desk.look()!!.found!!.seen.photos)
        take("three")
        pass()
        assertEquals(setOf("three.jpg"), there(place))
        assertEquals(1, (says() as BackupSays.Done).photos)
    }

    /*
     * Turned on from today. Fails if a photo from before goes up because another device moved the folder before the first pass
     * could begin, or because it was edited while backup was off.
     */
    @Test
    fun whatIsOlderThanTodayStays() {
        take("one")
        turnOn(fromToday = true)
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        assertEquals(BackupSaved.Saved, launched().backup.choose("Phone") { listOf(other) })
        pass()
        assertEquals(emptySet<String>(), there(other))
        take("two")
        pass()
        assertEquals(setOf("two.jpg"), there(other))
        desk.turnOff()
        storage.entries["$FOLDER/two.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "two, edited", 11, 2)
        turnOn(other, fromToday = true)
        take("three")
        pass()
        assertEquals(setOf("two.jpg", "three.jpg"), there(other))
        // Not from today: it is asked about, and its size counts.
        desk.turnOff()
        storage.entries["$FOLDER/three.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "three, edited", 13, 2)
        assertEquals("one never went, two and three were edited", 3, desk.takes(choice, place = other).photos)
        turnOn(other)
        pass()
        assertEquals(setOf("two.jpg", "three.jpg"), there(other))
        assertTrue("${says()}", says() is BackupSays.Older)
    }

    /*
     * The person chooses another folder from today, and no answer comes to that. Fails if what she said goes to the folder photos
     * still go to, or if it is forgotten by the time the record names the new one: the server had taken it, or takes it late.
     */
    @Test
    fun aChoiceWithoutAnAnswerKeepsWhatItWasAbout() {
        for (it in listOf("taken", "late")) {
            val (first, other) = listOf("$it, first", "$it, other").map { BackupPlace(server.workspace, server.folder(server.root, it)) }
            turnOn(first)
            pass()
            take(it)
            val inner = server.extraRoutes!!
            server.extraRoutes = { method, path, query, body ->
                val write = method != "GET" && path.takeLast(2) == listOf("documents", "backup")
                if (!write) inner(method, path, query, body) else {
                    if (it == "taken") inner(method, path, query, body)
                    503 to JSONObject().put("message", "Down.")
                }
            }
            assertTrue(runCatching { desk.choose(choice, other, null, null, fromToday = true) }.getOrNull() != BackupSaved.Saved)
            server.extraRoutes = inner
            if (it == "late") {
                // Photos go on to the folder they go to, by its own list.
                pass()
                assertEquals(setOf("$it.jpg"), there(first))
                assertEquals(BackupSaved.Saved, launched().backup.choose("Phone") { listOf(other) })
            }
            pass()
            assertEquals(it, emptySet<String>(), there(other))
            assertEquals(it, true, PhotoList(app, launched().mirror, server.userId).older(PhotoTarget(other.space, other.folder, open = false)).values.toSet().singleOrNull())
            take("$it, new")
            pass()
            assertEquals(it, setOf("$it, new.jpg"), there(other))
            desk.turnOff()
            storage.entries.keys.removeAll { name -> name != FOLDER }
            pass()
        }
    }

    /*
     * Another folder is chosen whenever a pass has just read where photos go. Fails if any goes up by what it read, if it reads on for
     * ever, or if the next pass, with nobody choosing, sends nothing.
     */
    @Test
    fun aPassThatReadTheRecordTooEarlyReadsItAgain() {
        take("one")
        val place = turnOn()
        val list = PhotoList(app, launched().mirror, server.userId)
        var reads = 0
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> inner(method, path, query, body).also { if (method == "GET" && path.takeLast(2) == listOf("documents", "backup")) list.chose(PhotoTarget(place.space, "${++reads}", open = false)) } }
        pass()
        assertEquals(3 to 0, reads to server.begins.size)
        server.extraRoutes = inner
        pass()
        assertEquals(setOf("one.jpg"), there(place))
    }

    /* The session ends while the phone's photos are gone through for Turn on. Fails if they are gone through to the end: names, sizes and dates, behind the lock. */
    @Test
    fun whatItWouldTakeIsNotCountedOnceItIsOver() {
        take("one", "two")
        val vault = launched()
        var asked = 0
        storage.onList = { if (++asked == 1) vault.close() }
        assertThrows(SessionEnded::class.java) { BackupDesk(app, ::phone) { vault }.takes(choice) }
        assertEquals("asked of the folder", 1, asked)
    }

    /*
     * A press on what the page showed a moment ago: it has looked anew since, and is about another question, folder or person now.
     * Fails if the press is taken for a yes to what nobody had read yet.
     */
    @Test
    fun aPressAnswersWhatWasDrawn() {
        take("one")
        val place = turnOn()
        pass()
        fun share(id: Int, name: String) {
            shares += JSONObject().put("id", "33333333-0000-4000-8000-00000000000$id").put("role", "viewer").put("keyEpoch", 1).put("createdAt", "2026-12-01T00:00:00.000Z").put("suite", 4)
                .put("grantee", JSONObject().put("id", "44444444-0000-4000-8000-00000000000$id").put("name", name).put("email", "$name@example.org"))
            server.audiences[place.folder] = (1..id).map { "person:44444444-0000-4000-8000-00000000000$it" }
        }
        val before = "Who can see this folder has just changed. Check it and try again."
        share(1, "maya")
        // The page asks what a run met.
        pass()
        val model = opened()
        settled { model.view?.asks is BackupAsks.Question }
        val drawn = model.view!!
        share(2, "erik")
        kotlinx.coroutines.runBlocking { model.look() }
        model.answer(drawn)
        settled { !model.busy }
        assertEquals(before, model.problem)
        assertEquals(2, ((desk.look()!!.asks as BackupAsks.Question).question.folders.single().who.size))
        model.problem = null
        // The same for the photos it was asked about, and for a folder chosen on the first page.
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        assertEquals(BackupSaved.Saved, desk.choose(choice, other, null, null, fromToday = false))
        kotlinx.coroutines.runBlocking { model.look() }
        for (press in listOf({ model.older(all = true, drawn) }, { model.anyway(drawn) }, { model.turnOn(BackupGoal("Photos", place), today = false) })) {
            press()
            settled { !model.busy }
            assertEquals(before, model.problem)
            model.problem = null
        }
        assertEquals(listOf(other), launched().backup.places())
        assertFalse("put away unanswered", model.putAway)
    }

    /* Fails if a recording whose kind only its app names goes up as a photo although videos are off, or if a question about it stays. */
    @Test
    fun everyVideoIsLeftOut() {
        storage.entries["$FOLDER/tape.ts"] = PickedFolderTest.Storage.Entry(FOLDER, "video/mp2t", "a tape", 6, 1)
        assertEquals(0, desk.takes(choice.copy(videos = false)).photos)
        val place = turnOn()
        val mirror = launched().mirror
        val target = PhotoTarget(place.space, place.folder, open = false)
        val from = PickedFolder(app.contentResolver, tree, PhotoList(app, mirror, server.userId)::keyed)
        PhotoList(app, mirror, server.userId).mayBeThere(target, from.source, listOf(AskedPhoto(from.photos {}.single().photo, "print")), emptyList())
        desk.change { it.copy(videos = false) }
        pass()
        assertEquals(emptySet<String>(), there(place))
        assertEquals(0 to 0, desk.look()!!.found!!.let { it.asked.size to it.seen.photos })
    }

    /* The phone can't open the drive just now. Fails if backup is called off for it, or if turning it off seems to have worked. */
    @Test
    fun aDriveThatCantBeOpenedIsNotOff() {
        take("one")
        turnOn()
        val shut = BackupDesk(app, ::phone) { null }
        assertThrows(StoreUnread::class.java) { shut.look() }
        assertThrows(StoreUnread::class.java) { shut.turnOff() }
        assertNotNull(Shared.photoBackup(app, server.userId))
    }

    /*
     * Turned off, and the server refuses to write it down, then answers nothing. Fails if the record goes on naming this phone; or
     * if an older job, still tidying up, takes it out after backup was turned on again.
     */
    @Test
    fun theRecordHearsOfItInTheEnd() {
        take("one")
        val place = turnOn()
        refuses = true
        desk.turnOff()
        refuses = false
        down = true
        assertEquals(PhotoBackup.Outcome.RETRY, pass())
        down = false
        pass()
        assertEquals(emptyList<BackupPlace>(), launched().backup.places())
        turnOn(place)
        val vault = launched()
        assertTrue(PhotoBackup.leaveRecord(vault, PhotoList(app, vault.mirror, server.userId)) { Shared.photoBackup(app, server.userId) == null })
        assertEquals(listOf(place), launched().backup.places())
    }

    /*
     * Nothing runs, and the phone waits. Fails if the screen says that it is sending, if it goes on saying what it waited for once
     * that is over, or if a phone out of reach says that backup is off.
     */
    @Test
    fun whatThePhoneWaitsForIsAskedNow() {
        take("one")
        turnOn()
        state = state.copy(costly = true)
        assertEquals(BackupSays.Held(BackupHold.COSTLY, 1, 9), says())
        state = state.copy(low = true, costly = false)
        assertEquals(BackupSays.Held(BackupHold.BATTERY, 1, 9), says())
        state = state.copy(low = false)
        assertEquals(BackupSays.Going(0, 1), says())
        down = true
        assertEquals(BackupSays.Going(0, 1), says())
    }

    /*
     * Once somebody gets the folder, photos wait for the person, who is told whom it is about, and go on with the yes. While
     * HushOS is closed the phone shows the question once, without a name; somebody else joining makes another one.
     */
    @Test
    fun whoElseSeesThemIsAsked() {
        val notices = shadowOf(app.getSystemService(android.app.NotificationManager::class.java))
        fun said() = notices.allNotifications.map { it.extras.getString("android.title") + "|" + it.extras.getString("android.text") }
        take("one")
        val place = turnOn()
        pass()
        fun share(nth: Int, name: String) = JSONObject().put("id", "33333333-0000-4000-8000-00000000000$nth").put("role", "viewer").put("keyEpoch", 1).put("createdAt", "2026-12-01T00:00:00.000Z").put("suite", 4)
            .put("grantee", JSONObject().put("id", "44444444-0000-4000-8000-00000000000$nth").put("name", name).put("email", "${name.lowercase()}@example.org"))
        shares += share(1, "Maya")
        server.audiences[place.folder] = listOf("person:44444444-0000-4000-8000-000000000001")
        take("two")
        pass()
        assertEquals("notices are off", emptyList<String>(), said())
        shadowOf(app).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        pass()
        val asked = listOf("New photos are waiting|Backup needs your answer.")
        assertEquals("not told of while notices were off", asked, said())
        BackupNotices.clear(app)
        pass()
        assertEquals("the same question again", emptyList<String>(), said())
        val erik = share(2, "Erik").also { shares += it }
        server.audiences[place.folder] = listOf("person:44444444-0000-4000-8000-000000000001", "person:44444444-0000-4000-8000-000000000002")
        pass()
        assertEquals("another one", asked, said())
        shares -= erik
        server.audiences[place.folder] = listOf("person:44444444-0000-4000-8000-000000000001")
        val view = desk.look()!!
        assertEquals(setOf("one.jpg"), there(place))
        val question = (view.asks as BackupAsks.Question).question
        assertEquals(listOf("maya@example.org"), question.folders.single().who.map { it.email })
        assertEquals(listOf("maya@example.org"), (view.audience as BackupAudience.Others).who.map { it.email })
        assertEquals(BackupSaved.Saved, desk.answer(question, null))
        pass()
        assertEquals(setOf("one.jpg", "two.jpg"), there(place))
        assertNull(desk.look()!!.asks)
        assertEquals("answered", emptyList<String>(), said())
    }

    /* Fails if a photo still goes, if what is in HushOS goes with it, or if the record keeps naming a phone that stopped. */
    @Test
    fun turnedOffNothingGoes() {
        take("one")
        val place = turnOn()
        pass()
        take("two")
        down = true
        desk.turnOff()
        pass()
        down = false
        assertEquals(listOf(place), launched().backup.places())
        // As the app starts, or opens again: nothing waits to be sent, and the record still has to hear.
        PhotoBackup.follow(app)
        assertEquals(1, WorkManager.getInstance(app).getWorkInfosByTag(PhotoBackup.TAG).get().count { !it.state.isFinished })
        pass()
        assertNull(desk.look())
        assertEquals(setOf("one.jpg"), there(place))
        assertEquals(emptyList<BackupPlace>(), launched().backup.places())
        PhotoBackup.follow(app)
        assertFalse(PhotoList.anyWaiting(app))
    }

    /* The folder doesn't say how large its files are. Fails if they are taken for nothing, and all of them seem to fit. */
    @Test
    fun whatNobodyMeasuredIsEstimated() {
        storage.entries["$FOLDER/a.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "a", null, 1)
        storage.entries["$FOLDER/b.mp4"] = PickedFolderTest.Storage.Entry(FOLDER, "video/mp4", "b", null, 1)
        assertEquals(BackupTakes(2, 63L shl 20, about = true), desk.takes(choice))
        assertEquals(BackupTakes(1, 3L shl 20, about = true), desk.takes(choice.copy(videos = false)))
    }

    private companion object { const val FOLDER = "primary:DCIM/Camera" }

    /* Fails if a file that was still being copied as backup was turned on from today goes up once it is whole. */
    @Test
    fun whatIsStillBeingCopiedIsOlderToo() {
        take("one")
        storage.entries["$FOLDER/old.jpg"] = PickedFolderTest.Storage.Entry(FOLDER, "image/jpeg", "ph", 2, 1, partial = true)
        val place = turnOn(fromToday = true)
        take("old", "new")
        pass()
        assertEquals(setOf("new.jpg"), there(place))
    }

    /* A record nobody can read, met before backup was ever on here. Fails if Turn on can only say that something went wrong, or if a yes doesn't get past it. */
    @Test
    fun aRecordNobodyCanReadIsBegunAnewAtTurnOn() {
        take("one")
        val place = turnOn()
        desk.turnOff()
        record = record!!.first + 1 to com.hushos.core.base64urlEncode(ByteArray(64) { 1 })
        val met = desk.choose(choice, place, null, null, fromToday = false)
        assertTrue("$met", met.wantsNewRecord)
        assertNull("nothing is on", desk.look())
        val model = opened()
        model.picked(tree)
        settled { model.goal != null }
        model.turnOn(model.goal, today = false)
        settled { model.anew }
        assertNull("$model", model.view)
        model.anew = false
        model.turnOn(model.goal, today = false, anew = true)
        settled { model.view != null }
        assertEquals(null, model.problem)
        assertEquals(BackupModel.At.STATUS, model.pages.last())
    }

    /*
     * The setup page. Fails if a folder that was taken out comes back at the next setup, or if the phone goes on giving HushOS a
     * folder nobody chose: one of a setup that was left, one taken out, all of them once backup is off or the account is gone.
     */
    @Test
    fun onlyFoldersInUseAreKept() {
        take("one")
        val other = DocumentsContract.buildTreeDocumentUri("photos.test", "other")
        storage.entries["other"] = PickedFolderTest.Storage.Entry(null, Document.MIME_TYPE_DIR, "", null, 1)
        // Robolectric gives its own list, which the desk's thread may be changing: copied again then.
        fun open(): Set<android.net.Uri> {
            while (true) try { return app.contentResolver.persistedUriPermissions.map { it.uri }.toSet() } catch (_: ConcurrentModificationException) { }
        }
        var model = opened()
        model.picked(tree)
        model.picked(other)
        settled { model.goal != null }
        assertEquals(setOf(tree, other), open())
        model.without(other)
        settled { open() == setOf(tree) }
        model.left()
        settled { open().isEmpty() }
        model = opened()
        model.picked(tree)
        settled { model.goal != null }
        model.turnOn(model.goal, today = false)
        settled { model.view != null }
        model.picked(other)
        settled { model.view!!.choice.folders == listOf(tree, other) }
        model.without(tree)
        settled { model.view!!.choice.folders == listOf(other) }
        assertEquals(setOf(other), open())
        opened()
        assertEquals("opened again while it is on", setOf(other), open())
        model.turnOff()
        settled { model.pages == listOf(BackupModel.At.INTRO) }
        assertEquals(emptySet<Uri>(), open())
        model.picked(other)
        settled { model.goal != null }
        assertEquals("the one taken out stays out", listOf(other), model.choice.folders)
        Shared.clearPhotos(app)
        assertEquals(emptySet<Uri>(), open())
    }
    private fun opened() = BackupModel(app, desk).also { model -> model.begin("${System.nanoTime()}"); settled { model.pages.isNotEmpty() } }
    /* What the page does goes over other threads and comes back to this one. */
    private fun settled(until: () -> Boolean) {
        val end = System.nanoTime() + 20_000_000_000
        while (!until()) {
            shadowOf(Looper.getMainLooper()).idle()
            check(System.nanoTime() < end) { "It never came to that." }
            Thread.sleep(5)
        }
        // And whatever that set off.
        repeat(20) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(5) }
    }
}
