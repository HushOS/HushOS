package com.hushos.app.data.photos

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.keptBackups
import com.hushos.core.BackupHold
import com.hushos.core.BackupNow
import com.hushos.core.BackupPlace
import com.hushos.core.BackupStop
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertThrows
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * A run of photo backup from end to end (BackupRun.kt), against FakeDrive. Going wrong it leaves photos out and says it is
 * done, sends a video over and over, or shows photos to somebody nobody said yes to. What is decided about one photo is held in
 * PhotoFinderTest, and how a batch is sent in BackupUploadsTest; the iPhone's twin is BackupRunTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackupRunTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val camera = server.folder(server.root, "Camera")
    private val place = BackupPlace(server.workspace, camera)
    private val gallery = Gallery()
    private val phone = Phone()
    private val maya = "22222222-0000-4000-8000-000000000002"
    private lateinit var vault: Vault

    @Volatile private var record: Pair<Int, String>? = null
    private val shares = CopyOnWriteArrayList<JSONObject>()
    /* As the bytes of a part arrive, or are asked for; what it answers is the store's status. */
    @Volatile private var onStore: (method: String) -> Int? = { null }
    private val puts = CopyOnWriteArrayList<String>()

    private class Phone : BackupPhone {
        @Volatile var state = BackupNow(online = true, costly = false, low = false, asked = false)
        override fun now() = state
        override var mobileData = false
        override var charging = false
        override var hour = 12
    }

    private class Gallery : PhotoLibrary {
        val photos = LinkedHashMap<String, Triple<ByteArray, String, Long>>()
        val broken = HashSet<String>()
        var reads = 0
        override val era = "library-1"
        override var source = "the phone"
        override var exact = true
        /* What it gives instead at its so-manieth opening, the first being 1. */
        var tears: (Int) -> Boolean = { false }
        var opened: () -> Unit = {}
        override fun whole() = true
        override fun mark(photo: PhotoRef) = photos[photo.id]?.second
        override fun open(photo: PhotoRef): ByteArrayInputStream {
            if (photo.id in broken) throw IOException("the phone can't read it now")
            val bytes = (photos[photo.id] ?: throw NoSuchPhoto()).first
            reads++
            opened()
            return ByteArrayInputStream(if (tears(reads)) bytes.copyOf(bytes.size / 2) else bytes)
        }
        /* `day`: when it was taken, the newest having the highest. */
        fun take(id: String, bytes: ByteArray, day: Int) { photos[id] = Triple(bytes, "1", 1_700_000_000_000L + day * 86_400_000L) }
        fun take(id: String, text: String, day: Int) = take(id, text.toByteArray(), day)
        fun listed() = photos.map { (id, its) -> PickedPhoto(PhotoRef(id), "$id.HEIC", "image/heic", its.first.size.toLong(), its.third) }
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "backup-run-test")
        freshMirror()
        Resumable.pause = {}
        server.extraRoutes = { method, path, _, body ->
            when {
                path.takeLast(2) == listOf("documents", "backup") -> if (method == "GET") 200 to JSONObject().put("document", record?.let(::view) ?: JSONObject.NULL)
                    else if (body.getInt("version") != (record?.first ?: 0)) 409 to JSONObject().put("code", "stale").put("message", "Changed.")
                    else 200 to JSONObject().put("document", view(((record?.first ?: 0) + 1 to body.getString("envelope")).also { record = it }))
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] in listOf("shares", "links") ->
                    200 to JSONObject().put(path[3], JSONArray(if (path[3] == "shares" && path[2] == camera) shares.toList() else emptyList<JSONObject>()))
                path.takeLast(2) == listOf("copies", "check") -> 200 to JSONObject().put("results", JSONArray(body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getJSONObject) }.map {
                    JSONObject().put("id", it.getString("id")).put("state", if (runCatching { server.node(it.getString("id")) }.isSuccess) "there" else "gone").put("placed", true)
                }))
                else -> null
            }
        }
        server.storeStatus = { method, path -> if (method == "PUT") puts += path; onStore(method) }
        vault = launched()
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(place) })
    }

    /* The app as its next launch finds this phone, what an earlier one left being let go of first. */
    private fun launched(): Vault = Vault(app, DriveApi(Shared.session(app)!!)).also {
        Reservations.settleAll(app) { upload, ws -> it.api.abortUpload(upload, ws) }
        it.listChildren(server.root)
        it.backup.deviceId = "11111111-0000-4000-8000-000000000001"
        it.backup.rest = {}
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
        assertEquals("copies left on the phone", emptyList<String>(), app.cacheDir.list().orEmpty().filter { it.startsWith("copy-") })
    }

    private fun view(row: Pair<Int, String>) = JSONObject().put("kind", "backup").put("version", row.first).put("envelope", row.second).put("updatedAt", "")
    private var clock = 1_800_000_000_000L
    private fun run(at: BackupPlace = place, newer: () -> Boolean = { false }, told: (Map<PhotoRef, BackupStands?>) -> Unit = {}, check: () -> Unit = {}) =
        BackupRun(vault, gallery, at, phone, now = { clock }).run({ gallery.listed() }, newer, told, check)!!
    private fun BackupRan.standing(where: BackupStands) = photos.filterValues { it == where }.keys.map { it.id }.toSet()
    /* The folder's files as another device of the account opens them, in the order they were begun. */
    private fun there(): List<String> {
        val other = Vault(app, vault.api).also { it.listChildren(server.root) }
        val names = other.listChildren(camera).associate { it.id to it.name.substringBefore('.') }
        return server.begins.mapNotNull { names[it.getJSONObject("node").getString("id")] }.distinct()
    }
    private fun share() {
        shares += JSONObject().put("id", "33333333-0000-4000-8000-000000000001").put("role", "viewer").put("keyEpoch", 1).put("createdAt", "2026-12-01T00:00:00.000Z").put("suite", 4)
            .put("grantee", JSONObject().put("id", maya).put("name", "Maya").put("email", "maya@example.org"))
        server.audiences[camera] = listOf("person:$maya")
    }

    /* Fails if a photo is left out, if the oldest go first, or if the next run reads or sends what is there already. */
    @Test
    fun aLibraryGoesUpNewestFirstAndOnce() {
        for (day in 1..60) gallery.take("$day", "photo $day", day)
        val ran = run()
        assertEquals(BackupEnds.Through, ran.ends)
        assertEquals((1..60).map { "$it" }.toSet(), ran.standing(BackupStands.IN_HUSHOS))
        assertEquals((60 downTo 1).map { "$it" }, there())
        val (reads, sent) = gallery.reads to puts.size
        vault = launched()
        assertEquals(60, run().standing(BackupStands.IN_HUSHOS).size)
        assertEquals(reads to sent, gallery.reads to puts.size)
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * A photo is on its way when somebody is let into the folder. Fails if it shows to them before the person said yes, or if
     * its bytes go a second time after that.
     */
    @Test
    fun nobodySeesWhatIsOnItsWayBeforeAYes() {
        gallery.take("1", "a photo", 1)
        onStore = { method -> if (method == "PUT") share(); null }
        val asks = run().ends as BackupEnds.Asks
        assertEquals(emptyList<String>(), there())
        assertEquals("nor on another day", asks::class, run().ends::class)
        onStore = { null }
        assertEquals(1, puts.size)
        vault = launched()
        assertEquals(BackupSaved.Saved, vault.backup.answer((run().ends as BackupEnds.Asks).question!!))
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf("1"), there())
        assertEquals("sent once", 1, puts.size)
    }

    /* Fails if the app being closed before the last step costs the bytes again, or gives the photo a second file. */
    @Test
    fun aRunCutOffBeforeItsEndIsFinishedByTheNext() {
        gallery.take("1", "a photo", 2)
        gallery.take("2", "another", 1)
        var stops = true
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (stops && path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        assertEquals(BackupEnds.Stopped(BackupStop.LATER), run().ends)
        vault = launched()
        assertEquals("kept over a start of the app", 2, server.uploadsHeld.size)
        stops = false
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(2, puts.size)
        assertEquals(2, server.children(camera).size)
    }

    /* The folder's keys change as a photo is finished, which this phone hasn't heard of. Fails if its bytes go a second time, in this run or in another. */
    @Test
    fun keysThatChangeOnTheWayCostNoByte() {
        gallery.take("1", "a photo", 1)
        var changed = false
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.last() == "complete-batch" && !changed) { changed = true; server.rekeyFolderAs(camera) }
            inner(method, path, query, body)
        }
        val ran = run()
        assertEquals(BackupEnds.Through, ran.ends)
        assertEquals(setOf("1"), ran.standing(BackupStands.IN_HUSHOS))
        assertEquals(1, puts.size)
        assertEquals(1, server.children(camera).size)
        vault = launched()
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals("the list holds the file it became", 1, puts.size)
    }

    /* The server fails for one photo as it is finished. Fails if that one goes up a second time beside itself, or is left behind. */
    @Test
    fun aPhotoThatWaitsIsNotSentAgain() {
        for (day in 1..2) gallery.take("$day", "photo $day", day)
        var fails: String? = null
        server.refusesInBatch = { id -> if (id in server.uploadsHeld && (fails ?: id.also { fails = it }) == id) "unavailable" else null }
        val ran = run()
        assertEquals(listOf(setOf("1"), setOf("2")), listOf(ran.standing(BackupStands.IN_HUSHOS), ran.standing(BackupStands.WAITS)))
        assertEquals(2 to 2, puts.size to server.begins.size)
        server.refusesInBatch = { null }
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(2 to 2, puts.size to server.begins.size)
    }

    /*
     * The person signs out while photos are sent, and in again. Fails if the run takes that for a photo's trouble and goes on, or
     * if the next one loses a photo or has it twice.
     */
    @Test
    fun aRunEndsWithItsSession() {
        for (day in 1..5) gallery.take("$day", "photo $day", day)
        var sent = 0
        onStore = { method -> if (method == "PUT" && ++sent == 2) vault.close(); null }
        assertThrows(SessionEnded::class.java) { run() }
        assertEquals("sent on after the end", 2, sent)
        onStore = { null }
        vault = launched()
        assertEquals((1..5).map { "$it" }.toSet(), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(5, there().size)
        assertEquals("nothing holds room", emptyList<BackupSent>(), vault.keptBackups())
    }

    /* Fails if a file goes on over mobile data, if the phone calls that the end, or if room stays held for what was dropped. */
    @Test
    fun aRunEndsWithTheWifi() {
        for (day in 1..3) gallery.take("$day", "photo $day", day)
        onStore = { method -> if (method == "PUT") phone.state = phone.state.copy(costly = true); null }
        val ran = run()
        assertEquals(BackupEnds.Held(BackupHold.COSTLY), ran.ends)
        assertEquals(1, puts.size)
        assertEquals(setOf("1", "2", "3"), ran.standing(BackupStands.WAITS))
        assertEquals("the one that is whole", 1, server.uploadsHeld.size)
        onStore = { null }
        val reads = gallery.reads
        assertEquals(BackupEnds.Held(BackupHold.COSTLY), run().ends)
        assertEquals("nothing is read for nothing", reads, gallery.reads)
        phone.mobileData = true
        assertEquals(3, run().standing(BackupStands.IN_HUSHOS).size)
        assertEquals(3, puts.size)
    }

    /*
     * Files an older app sent say nothing of their contents. A look reads only so much of them, and there may be more. Fails if
     * the run ends after the first few, if it sends the photos instead, or if a new one waits for them.
     */
    @Test
    fun olderPhotosAreComparedAfterTheNewOnes() {
        fun large(letter: Char) = ByteArray(33 shl 20) { letter.code.toByte() }
        for (letter in listOf('a', 'b', 'c')) {
            server.file(camera, "$letter.HEIC", large(letter), mime = "image/heic")
            gallery.take("$letter", large(letter), 'd' - letter)
        }
        gallery.take("new", "a new one", 4)
        val newThere = ArrayList<Boolean>()
        val run = BackupRun(vault, gallery, place, phone)
        val stands = HashMap<PhotoRef, BackupStands?>()
        val ran = run.run({ gallery.listed() }, told = {
            stands += it
            if (stands.containsValue(BackupStands.COMPARES)) newThere += stands[PhotoRef("new")] == BackupStands.IN_HUSHOS
        })!!
        assertEquals(setOf("a", "b", "c", "new"), ran.standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf("new"), there())
        assertEquals("the new one is there while an older one is still compared", listOf(true, true), newThere)
        assertEquals("a photo is read again for its upload alone", 5, gallery.reads)
    }

    /* Fails if a photo taken while the older ones go up has to wait for them all. */
    @Test
    fun aPhotoTakenMeanwhileGoesNext() {
        for (day in 1..120) gallery.take("$day", "photo $day", day)
        var came = false
        run(newer = { if (came) false else { came = true; gallery.take("new", "just taken", 200); true } })
        assertEquals(50, there().indexOf("new"))
        assertEquals(121, there().size)
    }

    /* Fails if one bad photo stops the others, or if one the server won't take is said to be backed up. */
    @Test
    fun onePhotoHoldsUpNoOther() {
        for (day in 1..4) gallery.take("$day", "photo $day", day)
        gallery.broken += "4"
        val refused = ArrayList<String>()
        server.refusesInBatch = { id -> if (refused.isEmpty() || id in refused) "too-large".also { refused += id } else null }
        val ran = run()
        assertEquals(BackupEnds.Through, ran.ends)
        assertEquals(setOf("4"), ran.standing(BackupStands.WAITS))
        assertEquals(setOf("3"), ran.standing(BackupStands.TOO_LARGE))
        assertEquals(listOf("2", "1"), there())
    }

    /*
     * The store refuses every fourth over a long night, or every one. Fails if the few add up until the run ends with photos left
     * behind, if a photo is tried a third time and the run finds no end, or if the whole library is read and sealed for a store
     * that takes nothing.
     */
    @Test
    fun aFewTheStoreRefusesEndNoRun() {
        for (day in 1..10) gallery.take("$day", "photo $day", day)
        onStore = { method -> if (method == "PUT" && puts.distinct().indexOf(puts.last()) % 4 == 3) 400 else null }
        val ran = run()
        assertEquals(BackupEnds.Through, ran.ends)
        assertEquals(9 to 1, ran.standing(BackupStands.IN_HUSHOS).size to ran.standing(BackupStands.WAITS).size)
        assertEquals("two went twice", 12, puts.distinct().size)
        assertEquals(9, there().size)
        for (day in 11..20) gallery.take("$day", "photo $day", day)
        val before = puts.distinct().size
        onStore = { method -> if (method == "PUT") 400 else null }
        assertEquals(BackupEnds.Stopped(BackupStop.LATER), run().ends)
        assertEquals(before + 3, puts.distinct().size)
    }

    /* Fails if the rest of the library is begun, one batch after another, where there is no room for any of it. */
    @Test
    fun aFullDriveEndsTheRun() {
        for (day in 1..120) gallery.take("$day", "photo $day", day)
        server.refusesInBatch = { "over-quota" }
        assertEquals(BackupEnds.Stopped(BackupStop.FULL), run().ends)
        assertEquals(1, server.requests.count { it.endsWith("begin-batch") })
    }

    /* Fails if the whole library is read while HushOS doesn't answer, at every run anew. */
    @Test
    fun aServerThatIsDownCostsOneLook() {
        for (day in 1..120) gallery.take("$day", "photo $day", day)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "changes") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        assertEquals(BackupEnds.Stopped(BackupStop.LATER), run().ends)
        assertTrue("${gallery.reads}", gallery.reads <= 50)
    }

    /* The person chose another folder while photos waited. Fails if they still turn up in the old one, or hold room there. */
    @Test
    fun whatWaitsForAFolderNoLongerChosenIsLetGoOf() {
        gallery.take("1", "a photo", 1)
        onStore = { method -> if (method == "PUT") share(); null }
        run()
        assertEquals(1, server.uploadsHeld.size)
        onStore = { null }
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        vault.listChildren(server.root)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(other) })
        assertEquals(setOf("1"), run(other).standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf(0, 1), listOf(server.children(camera).size, server.children(other.folder).size))
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * The person turns backup off, or chooses another folder, while photos are read or sent. Fails if one still turns up in the
     * folder, is begun, or holds room there.
     */
    @Test
    fun aRunEndsWithTheChoiceOfItsFolder() {
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        vault.listChildren(server.root)
        for (day in 1..3) gallery.take("$day", "photo $day", day)
        fun chosen(some: List<BackupPlace>) = assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { some })
        for (now in listOf(emptyList(), listOf(other))) {
            chosen(listOf(place))
            puts.clear()
            assertEquals(BackupEnds.NotChosen, run(check = { if (puts.size == 1) { puts += "chosen"; chosen(now) } }).ends)
            assertEquals(emptyList<String>(), there())
            assertEquals(emptySet<String>() to emptyList<BackupSent>(), server.uploadsHeld to vault.keptBackups())
            chosen(listOf(place))
            val begun = server.begins.size
            gallery.opened = { gallery.opened = {}; chosen(now) }
            assertEquals(BackupEnds.NotChosen, run().ends)
            assertEquals("begun for a folder nobody chose", begun, server.begins.size)
        }
    }

    /*
     * A photo changes as it is copied to be sent, or its last bytes don't come. Fails if half of it counts as backed up, or if the
     * whole one never goes.
     */
    @Test
    fun onlyTheBytesThatWereComparedGoUp() {
        gallery.take("1", "a photo", 1)
        gallery.tears = { it % 2 == 0 }
        val ran = run()
        assertEquals(BackupEnds.Through to setOf("1"), ran.ends to ran.standing(BackupStands.WAITS))
        assertEquals(0, server.begins.size)
        gallery.tears = { false }
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf("1"), there())
    }

    /* Fails if one line of what waits that can't be read keeps every photo from HushOS for good. */
    @Test
    fun aLineThatCantBeReadStopsNothing() {
        gallery.take("1", "a photo", 1)
        run()
        vault.mirror.photoRows { db -> db.execSQL("INSERT INTO photos_waiting VALUES ('44444444-0000-4000-8000-000000000001', '{')") }
        gallery.take("2", "another", 2)
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(0, vault.mirror.photosRead { db -> db.rawQuery("SELECT upload_id FROM photos_waiting", null).use { it.count } })
    }

    /*
     * A photo may be one of two files: reading the first broke off three times, so it waits for a night on power, and of the
     * second HushOS has no bytes. Fails if the second counts as progress at every look, for the run then never ends.
     */
    @Test
    fun aFileWithoutBytesIsAskedForOnce() {
        val (broken, _) = listOf("a", "b").map { server.file(camera, "$it.HEIC", "photo $it".toByteArray(), mime = "image/heic") }
        gallery.take("1", "photo 1", 1)
        val list = PhotoList(app, vault.mirror, vault.api.session.userId)
        repeat(3) { list.breaks(server.node(broken).version!!.id) }
        onStore = { method -> if (method == "GET") 404 else null }
        var looks = 0
        val ran = run(newer = { if (++looks > 20) throw AssertionError("no end to it"); false })
        assertEquals(setOf("1"), ran.standing(BackupStands.COMPARES))
    }

    /*
     * The bytes couldn't be hashed as the photos were begun, and the server keeps one for later. Fails if the phone doesn't know
     * that photo in what waits, and sends it a second time beside itself.
     */
    @Test
    fun whatWaitsIsKnownByTheBytesThatWereCompared() {
        gallery.take("1", "a photo", 1)
        fun staged() = app.cacheDir.listFiles().orEmpty().filter { it.name.startsWith("copy-") }.flatMap { it.listFiles().orEmpty().toList() }
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.takeLast(2) == listOf("documents", "backup")) staged().forEach { it.setReadable(false) }
            if (path.last() == "begin-batch") staged().forEach { it.setReadable(true) }
            inner(method, path, query, body)
        }
        gallery.take("2", "another", 2)
        var fails: String? = null
        server.refusesInBatch = { id -> if (id in server.uploadsHeld && (fails ?: id.also { fails = it }) == id) "unavailable" else null }
        assertEquals(setOf("2"), run().standing(BackupStands.WAITS))
        assertEquals(2 to 2, server.begins.size to puts.size)
        server.refusesInBatch = { null }
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(2, server.begins.size)
    }

    /* The Wi-Fi goes, and nobody answers any more. Fails if each of fifty photos is asked about and waits out its time, or if one holds room for good. */
    @Test
    fun oneQuestionWithoutAnAnswerIsEnough() {
        for (day in 1..5) gallery.take("$day", "photo $day", day)
        onStore = { method -> if (method == "PUT") phone.state = phone.state.copy(costly = true); null }
        val inner = server.extraRoutes!!
        val asked = CopyOnWriteArrayList<String>()
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") { asked += path[path.size - 2]; 503 to JSONObject().put("message", "Down.") } else inner(method, path, query, body) }
        assertEquals(BackupEnds.Held(BackupHold.COSTLY), run().ends)
        assertEquals(1, asked.distinct().size)
        assertEquals(5, server.uploadsHeld.size)
        server.extraRoutes = inner
        vault = launched()
        assertEquals("the one that is whole", 1, server.uploadsHeld.size)
    }

    /*
     * Fails if a screen that follows what it is told ends up with another picture than the run, a photo deleted meanwhile among
     * it, or if it is told of the whole library again after every fifty.
     */
    @Test
    fun aScreenIsToldWhatChanged() {
        for (day in 1..60) gallery.take("$day", "photo $day", day)
        val told = ArrayList<Map<PhotoRef, BackupStands?>>()
        val ran = run(newer = { gallery.photos.remove("60") != null }, told = { told += it })
        val seen = HashMap<PhotoRef, BackupStands?>().also { all -> told.forEach(all::putAll) }
        assertEquals(ran.photos, seen.filterValues { it != null })
        assertEquals(59, ran.photos.size)
        assertEquals("fifty, the one that is gone with the next, and the rest", listOf(50, 2, 9), told.map { it.size })
    }

    /*
     * A picked folder's photo is edited and keeps its size and date. Fails if that is never found out, if the phone reads every
     * photo of the folder at each run or on its battery, if it begins anew each time the charger is pulled, or if an edit that was
     * found and couldn't be sent waits for another month.
     */
    @Test
    fun onceAMonthEveryPhotoIsReadAgain() {
        gallery.exact = false
        for (day in 1..60) gallery.take("%02d".format(day), "photo $day", day)
        assertEquals(60, run().standing(BackupStands.IN_HUSHOS).size)
        gallery.take("55", "EDITED 55".takeLast(8), 55)
        fun reads(): Int = gallery.reads.let { before -> run(); gallery.reads - before }
        phone.charging = true
        assertEquals(0, reads())
        clock += 31L * 86_400_000
        phone.charging = false
        assertEquals(0, reads())
        phone.charging = true
        gallery.opened = { phone.charging = false }
        assertEquals("the charger is pulled", 50, reads())
        gallery.opened = {}
        phone.charging = true
        onStore = { method -> if (method == "PUT") 400 else null }
        assertTrue("goes on where it was", reads() < 20)
        assertEquals(60, server.children(camera).size)
        onStore = { null }
        run()
        assertEquals("the edit is a file of its own", 61, server.children(camera).size)
        assertEquals(0, reads())
        gallery.take("55", "ANOTHER1", 55)
        gallery.broken += "55"
        clock += 31L * 86_400_000
        run()
        gallery.broken.clear()
        phone.charging = false
        run()
        assertEquals("one that couldn't be read then", 62, server.children(camera).size)
    }

    /* The person picked two folders, both for one in HushOS. Fails if one's month counts for the other, whose edits are never found then. */
    @Test
    fun eachPickedFolderHasItsMonth() {
        gallery.exact = false
        phone.charging = true
        for (day in 1..3) gallery.take("$day", "photo $day", day)
        fun reads(from: String): Int { gallery.source = from; return gallery.reads.let { before -> run(); gallery.reads - before } }
        reads("one")
        reads("two")
        clock += 31L * 86_400_000
        assertEquals(listOf(3, 3, 0, 0), listOf(reads("one"), reads("two"), reads("one"), reads("two")))
    }

    /* Photos wait at the server with every byte, more than one request takes. */
    private fun many(how: String): Vault {
        for (day in 1..60) gallery.take("$how $day", "photo $day, $how", day)
        val first = HashSet<String>()
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.last() == "complete-batch") first += body.getJSONArray("uploads").getJSONObject(0).getString("id")
            inner(method, path, query, body)
        }
        server.refusesInBatch = { id -> if (id in server.uploadsHeld && id !in first) "unavailable" else null }
        run()
        server.extraRoutes = inner
        server.refusesInBatch = { null }
        return launched()
    }

    /*
     * The person turns backup off on another screen while the server makes files of what waits. Fails if one more request goes out
     * for the old folder: the next fifty, the same fifty once more because no answer came, or the ones that need new keys.
     */
    @Test
    fun nothingBecomesAFileOnceBackupIsOff() {
        for (how in listOf("answered", "no answer", "new keys")) {
            assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(place) })
            val other = many(how)
            assertTrue("$how: ${vault.keptBackups().size}", vault.keptBackups().size > 50)
            val before = server.children(camera).size
            val asked = ArrayList<String>()
            val inner = server.extraRoutes!!
            server.extraRoutes = { method, path, query, body ->
                if (path.last() in listOf("complete-batch", "attach-batch")) {
                    asked += path.last()
                    if (how == "new keys" && asked.size == 1) server.rekeyFolderAs(camera)
                }
                if (how == "no answer" && path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body)
            }
            // As this run looks at the record next.
            var turned = false
            server.beforeAnswer = { method, path ->
                if (method == "GET" && path.endsWith("documents/backup") && asked.isNotEmpty() && !turned) {
                    turned = true
                    assertEquals(BackupSaved.Saved, other.backup.choose("Phone") { emptyList() })
                }
            }
            assertEquals(how, BackupEnds.NotChosen, run().ends)
            server.beforeAnswer = null
            server.extraRoutes = inner
            assertEquals(how, listOf("complete-batch"), asked)
            assertEquals(how, if (how == "answered") 50 else 0, server.children(camera).size - before)
            assertEquals(how, emptySet<String>() to emptyList<BackupSent>(), server.uploadsHeld to vault.keptBackups())
            assertEquals("$how: turned on again by nobody", emptyList<BackupPlace>(), other.backup.places())
            gallery.photos.clear()
            vault = launched()
        }
    }

    /*
     * The person chose another folder, nobody answered as the photo was let go of, and the phone's disk was full. Then the first
     * folder again. Fails if the photo turns up there all the same: it may be deleted from the phone by now.
     */
    @Test
    fun whatWasLetGoOfIsNeverFinished() {
        gallery.take("1", "a photo", 1)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        run()
        gallery.photos.clear()
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        vault.listChildren(server.root)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(other) })
        server.extraRoutes = { method, path, query, body -> if (path.last() == "abort") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        val rename = Reservations.rename
        Reservations.rename = { _, _ -> false }
        try { run(other) } finally { Reservations.rename = rename }
        // Closed, the app knows what is on its disk.
        Reservations.forgetHeld()
        vault = launched()
        assertEquals(1, server.uploadsHeld.size)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(place) })
        assertEquals(BackupEnds.Through, run().ends)
        server.extraRoutes = inner
        vault = launched()
        run()
        assertEquals(0 to 0, server.children(camera).size to server.uploadsHeld.size)
    }

    /* The copy is changed after it was compared and before it is begun. Fails if those bytes go up, and the photo counts as backed up. */
    @Test
    fun aCopyThatChangedIsNotSent() {
        gallery.take("1", "a photo", 1)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            if (path.takeLast(2) == listOf("documents", "backup"))
                app.cacheDir.listFiles().orEmpty().filter { it.name.startsWith("copy-") }.forEach { copies -> copies.listFiles().orEmpty().forEach { it.writeText("b photo") } }
            inner(method, path, query, body)
        }
        assertEquals(setOf("1"), run().standing(BackupStands.WAITS))
        assertEquals(0, server.begins.size)
        server.extraRoutes = inner
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
    }
}
