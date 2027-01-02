package com.hushos.app.data.photos

import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.BackupSaved
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.backupNames
import com.hushos.app.data.vault.keptBackups
import com.hushos.app.data.vault.largeBackups
import com.hushos.app.data.vault.leftBackups
import com.hushos.core.BackupHold
import com.hushos.core.BackupNow
import com.hushos.core.BackupPlace
import com.hushos.core.BackupStop
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoSent
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.CancellationException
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
import org.robolectric.Robolectric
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
    /* How many files each question of `copies/check` was about, and what it says of all but those that are there. */
    private val asked = CopyOnWriteArrayList<Int>()
    @Volatile private var copies = "there"
    /* The server's answer to who can open the folder. */
    @Volatile private var away: Pair<Int, JSONObject>? = null
    /* As the bytes of a part arrive, or are asked for; what it answers is the store's status. */
    @Volatile private var onStore: (method: String) -> Int? = { null }
    private val puts = CopyOnWriteArrayList<String>()

    private class Phone : BackupPhone {
        @Volatile var state = BackupNow(online = true, costly = false, low = false, asked = false)
        override fun now() = state
        override var mobileData = false
        override var charging = false
        override var hour = 12
        override var room: Long? = null
    }

    private class Gallery : PhotoLibrary {
        val photos = LinkedHashMap<String, Triple<ByteArray, String, Long>>()
        val broken = HashSet<String>()
        /* There, and not listed for now. */
        val unfinished = HashSet<String>()
        override fun has(photo: PhotoRef) = photo.id in photos
        /* Which were asked for their marks, in order. */
        val looked = ArrayList<String>()
        /* Listed, and gone as they are opened; `unmarked`: also as their marks are asked for. */
        val vanished = HashSet<String>()
        var unmarked = false
        var reads = 0
        override val era = "library-1"
        override var source = "the phone"
        override var exact = true
        /* What it gives instead at its so-manieth opening, the first being 1. */
        var tears: (Int) -> Boolean = { false }
        /* How many bytes its so-manieth reading leaves off at the end, the first being 1. */
        var short: (Int) -> Int = { 0 }
        /* Which were read, in order. */
        val asked = ArrayList<String>()
        /* It says how large each is. */
        var sizes = true
        var opened: () -> Unit = {}
        /* Before each piece that is taken of one, and how many were. */
        var given: (Int) -> Unit = {}
        var pieces = 0
        override fun whole() = true
        override fun mark(photo: PhotoRef) = photos.also { looked += photo.id }[photo.id]?.second?.takeUnless { unmarked && photo.id in vanished }
        override fun open(photo: PhotoRef): ByteArrayInputStream {
            if (photo.id in vanished) throw NoSuchPhoto()
            if (photo.id in broken) throw IOException("the phone can't read it now")
            val bytes = (photos[photo.id] ?: throw NoSuchPhoto()).first
            reads++
            asked += photo.id
            opened()
            // A few bytes less at a time than are asked for, as a pipe hands them over.
            return object : ByteArrayInputStream(if (tears(reads)) bytes.copyOf(bytes.size / 2) else if (short(reads) > 0) bytes.copyOf(bytes.size - short(reads)) else bytes) {
                override fun read(into: ByteArray, at: Int, length: Int): Int { given(++pieces); return super.read(into, at, minOf(length, 999_983)) }
            }
        }
        /* `day`: when it was taken, the newest having the highest. */
        fun take(id: String, bytes: ByteArray, day: Int) { photos[id] = Triple(bytes, "1", 1_700_000_000_000L + day * 86_400_000L) }
        fun take(id: String, text: String, day: Int) = take(id, text.toByteArray(), day)
        /* It names each photo twice. */
        var doubled = false
        /* The names of some; else they are named by their ids. */
        val names = HashMap<String, String>()
        fun listed() = photos.filterKeys { it !in unfinished }.map { (id, its) -> PickedPhoto(PhotoRef(id), names[id] ?: "$id.HEIC", if (names[id].orEmpty().endsWith(".MOV")) "video/quicktime" else "image/heic", its.first.size.toLong().takeIf { sizes }, its.third) }.let { if (doubled) it + it else it }
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "backup-run-test")
        freshMirror()
        Resumable.pause = {}
        server.extraRoutes = { method, path, _, body ->
            when {
                away != null && method == "GET" && path.takeLast(2) == listOf(camera, "children") -> away
                path.takeLast(2) == listOf("documents", "backup") -> if (method == "GET") 200 to JSONObject().put("document", record?.let(::view) ?: JSONObject.NULL)
                    else if (body.getInt("version") != (record?.first ?: 0)) 409 to JSONObject().put("code", "stale").put("message", "Changed.")
                    else 200 to JSONObject().put("document", view(((record?.first ?: 0) + 1 to body.getString("envelope")).also { record = it }))
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] in listOf("shares", "links") ->
                    200 to JSONObject().put(path[3], JSONArray(if (path[3] == "shares" && path[2] == camera) shares.toList() else emptyList<JSONObject>()))
                path.takeLast(2) == listOf("copies", "check") -> 200 to JSONObject().put("results", JSONArray(body.getJSONArray("items").also { asked += it.length() }.let { all -> (0 until all.length()).map(all::getJSONObject) }.map {
                    JSONObject().put("id", it.getString("id")).put("state", if (runCatching { server.node(it.getString("id")) }.isSuccess) copies else "gone").put("placed", true)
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
    private fun run(at: BackupPlace = place, newer: () -> Boolean = { false }, told: (Map<PhotoRef, BackupStands?>) -> Unit = {}, agreedFor: Int = 16, check: () -> Unit = {}) =
        BackupRun(vault, gallery, at, phone, now = { clock }, agreedFor = agreedFor).run({ gallery.listed() }, newer, told, check)!!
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

    /*
     * All of a photo is sent, and the app is closed before it becomes a file. Somebody is let into the folder while it is closed.
     * Fails if the next start makes the file without asking: they would see a photo that the person never agreed to show them.
     * And if the yes costs its bytes again.
     */
    @Test
    fun aShareWhileTheAppIsClosedIsAskedAboutFirst() {
        gallery.take("1", "a photo", 1)
        assertThrows(JobStopped::class.java) { run(check = { if (puts.isNotEmpty()) throw JobStopped() }) }
        assertEquals(1 to 1, puts.size to server.uploadsHeld.size)
        share()
        vault = launched()
        val asks = run().ends as BackupEnds.Asks
        assertEquals(emptyList<String>(), there())
        assertEquals(BackupSaved.Saved, vault.backup.answer(asks.question!!))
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

    /* A round for the new ones of each picked folder. Fails if a file is read from HushOS in it: the next folder's photos would wait for that, too. */
    @Test
    fun theRoundForNewPhotosComparesNothing() {
        server.file(camera, "a.HEIC", "a photo".toByteArray(), mime = "image/heic")
        gallery.take("a", "a photo", 1)
        // Of another length, or it might be that file.
        gallery.take("new", "another photo", 2)
        fun round(onlyNew: Boolean) = BackupRun(vault, gallery, place, phone, now = { clock }).run({ gallery.listed() }, onlyNew = onlyNew)!!
        val ran = round(true)
        assertEquals(setOf("new") to setOf("a"), ran.standing(BackupStands.IN_HUSHOS) to ran.standing(BackupStands.COMPARES))
        assertEquals(setOf("a", "new"), round(false).standing(BackupStands.IN_HUSHOS))
        assertEquals(1, puts.size)
    }

    /*
     * A library so large that no job gets through it: each run is stopped after sixty marks. Fails if a new photo waits for the
     * look at those that are there, if every run begins that look at the same end, so that an edit at the other is never found, or if
     * a large video waits for a run that gets through it all, or if one that does says it is through without a look at those the
     * run before it had looked at.
     */
    @Test
    fun aLookGoesOnWhereTheLastOneStopped() {
        for (day in 1..150) gallery.take("$day", "photo $day", day)
        assertEquals(150, run().standing(BackupStands.IN_HUSHOS).size)
        gallery.photos["1"] = gallery.photos.getValue("1").copy(first = "photo I".toByteArray(), second = "2")
        gallery.take("new", "a new one", 0)
        val video = video(81)
        film("film", video, 0)
        val every = BackupRun.keepsEvery
        BackupRun.keepsEvery = 0
        try {
            repeat(4) { round ->
                vault = launched()
                gallery.looked.clear()
                val sent = puts.size
                runCatching { run(check = { if (gallery.looked.size >= 60) throw JobStopped() }) }
                if (round == 0) assertEquals("the new one", 1, puts.size - sent)
            }
        } finally { BackupRun.keepsEvery = every }
        assertTrue(landed("film.MOV", video))
        assertEquals("photo 1's edit is a file of its own", 153, server.children(camera).size)
        run()
        assertEquals(153, server.children(camera).size)
        gallery.looked.clear()
        run()
        assertEquals("a look that got to its end begins anew", "150", gallery.looked.first())
        BackupRun.keepsEvery = 0
        try {
            gallery.looked.clear()
            runCatching { run(check = { if (gallery.looked.size >= 60) throw JobStopped() }) }
        } finally { BackupRun.keepsEvery = every }
        gallery.photos["150"] = gallery.photos.getValue("150").copy(first = "photo CL".toByteArray(), second = "2")
        assertEquals(BackupEnds.Through, run().ends)
        assertEquals(154, server.children(camera).size)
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
        // Written down as the choice was made, and the app closed right after.
        val late = vault.leftBackups().single()
        PhotoList(app, vault.mirror, vault.api.session.userId).run { waited(late.uploadId); wait(late.copy(left = false)) }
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

    /* Photos whose begin got no answer are let go of at the server by the next run, and go up under new ids. */
    @Test
    fun photosBegunUnheardHoldNoRoom() {
        for (day in 1..3) gallery.take("$day", "photo $day", day)
        server.dropReply = { _, path -> path.endsWith("begin-batch") }
        assertEquals(setOf("1", "2", "3"), run().standing(BackupStands.WAITS))
        val held = server.uploadsHeld
        assertEquals(3, held.size)
        server.dropReply = null
        assertEquals(setOf("1", "2", "3"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(emptySet<String>(), server.uploadsHeld)
        assertTrue("$puts", puts.none { put -> held.any { it in put } })
        assertTrue(!PhotoList.anyWaiting(app))
    }

    /* The copy a photo is sent from has no name on the disk once its small picture is made. */
    @Test
    fun aCopyHasNoNameOnceItWasLookedAt() {
        for (day in 1..3) gallery.take("$day", "photo $day", day)
        val left = CopyOnWriteArrayList<String>()
        fun look() { left += app.cacheDir.listFiles().orEmpty().filter { it.name.startsWith("copy-") }.flatMap { it.list().orEmpty().toList() } }
        var begun = 0
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "begin-batch") { begun++; look() }; inner(method, path, query, body) }
        onStore = { look(); null }
        assertEquals(setOf("1", "2", "3"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(1 to emptyList<String>(), begun to left.toList())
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
        assertEquals("fifty, and the one that is gone with those that were not there yet", listOf(50, 11), told.map { it.size })
    }

    /*
     * A file that doesn't open here may be any of these photos, and the person wants them sent all the same. Fails if one goes
     * before she says so, if her yes is for one that was edited or came after she was asked, if a restart loses it, or if it
     * outlives the photo's landing.
     */
    @Test
    fun aYesIsForThePhotosThatWereCounted() {
        val target = PhotoTarget(place.space, place.folder, open = false)
        fun list() = PhotoList(app, vault.mirror, server.userId)
        fun counted() = list().asked(target)
        server.damage(server.file(camera, "IMG_0.HEIC", "a photo, 0".toByteArray()))
        for (id in listOf("1", "2", "3")) gallery.take(id, "a photo, $id", 1)
        assertEquals(setOf("1", "2", "3"), run().standing(BackupStands.MAY_BE_THERE))
        val asked = counted()
        assertEquals(setOf("1", "2", "3"), asked.map { it.photo.id }.toSet())
        gallery.take("4", "a photo, 4", 2)
        gallery.photos["2"] = gallery.photos.getValue("2").copy(first = "a photo. 2".toByteArray(), second = "2")
        gallery.photos.remove("3")
        list().anyway(target, asked)
        assertEquals("every one has its yes", emptyList<AskedPhoto>(), counted())
        away = 503 to JSONObject().put("message", "down")
        run()
        away = null
        vault = launched()
        val ran = run()
        assertEquals(setOf("1") to setOf("2", "4"), ran.standing(BackupStands.IN_HUSHOS) to ran.standing(BackupStands.MAY_BE_THERE))
        assertEquals("what a screen counts now", setOf("2", "4"), counted().map { it.photo.id }.toSet())
        // One that is left out while its app fetches it anew keeps its question, and its yes.
        list().anyway(target, counted().filter { it.photo.id == "4" })
        gallery.unfinished += "4"
        run()
        gallery.unfinished.clear()
        assertEquals(1, vault.mirror.photosRead { db -> db.rawQuery("SELECT COUNT(*) FROM photos_asked WHERE photo = '4' AND anyway != 0", null).use { it.moveToFirst(); it.getInt(0) } })
        // Asked anew, for the rest of this.
        list().mayBeThere(target, gallery.source, listOf(AskedPhoto(PhotoRef("4"), "none")), emptyList())
        run()
        // A press on what was shown before says nothing of the edit.
        list().anyway(target, asked)
        assertEquals(setOf("2", "4"), run().standing(BackupStands.MAY_BE_THERE))
        // Nor does the one that was meant for "1" stay, now that it is in HushOS.
        val kept = vault.mirror.photosRead { db -> db.rawQuery("SELECT photo FROM photos_asked ORDER BY photo", null).use { rows -> generateSequence { if (rows.moveToNext()) rows.getString(0) else null }.toList() } }
        assertEquals(listOf("2", "4"), kept)
        // One that is noted as being in HushOS isn't asked about from then on, also when the look that found it goes no further.
        val two = counted().single { it.photo.id == "2" }
        list().change(target, two.photo, "") { ListedPhoto(PhotoSent("2", two.print, false, false, null, emptyList()), Copy("n", "v"), 0, false) }
        assertEquals(setOf("4"), counted().map { it.photo.id }.toSet())
        // One that is lost goes up again, and is still asked about.
        list().change(target, asked.single { it.photo.id == "1" }.photo, "") { it!!.copy(sent = it.sent.copy(lost = PhotoLoss.MISSING)) }
        list().mayBeThere(target, "", listOf(asked.single { it.photo.id == "1" }), emptyList())
        list().change(target, asked.single { it.photo.id == "1" }.photo, "") { it!!.copy(shared = true) }
        assertEquals(setOf("1", "4"), counted().map { it.photo.id }.toSet())
    }

    /*
     * Backup is turned on where HushOS has photos already, and these were on the phone before. Fails if one it lacks goes before
     * the person said so, if one that came later waits with them, if one that is there is asked about, or if the answer isn't kept.
     */
    @Test
    fun olderPhotosWaitForAnAnswer() {
        val target = PhotoTarget(place.space, place.folder, open = false)
        fun list() = PhotoList(app, vault.mirror, server.userId)
        gallery.take("1", "a photo", 1)
        run()
        gallery.take("again", "a photo", 1)
        for (id in listOf("2", "3")) gallery.take(id, "photo $id", 2)
        list().keepOlder(target, gallery.photos.keys.map { PhotoRef(it) }, off = false)
        gallery.take("4", "photo 4", 1)
        fun stands() = run().let { it.standing(BackupStands.IN_HUSHOS) to it.standing(BackupStands.OLDER) }
        assertEquals(setOf("1", "again", "4") to setOf("2", "3"), stands())
        vault = launched()
        assertEquals(setOf("1", "again", "4") to setOf("2", "3"), stands())
        assertEquals(2, server.children(camera).size)
        val all = gallery.photos.keys.map { PickedPhoto(PhotoRef(it), "$it.HEIC", "image/heic", 1, 1) }
        list().answerOlder(target, all = false)
        assertEquals(setOf("1", "again", "4"), list().wanted(target, all, videos = true).map { it.photo.id }.toSet())
        list().keepOlder(target, listOf("2", "3").map { PhotoRef(it) }, off = false)
        list().answerOlder(target, all = true)
        assertEquals(setOf("1", "again", "2", "3", "4") to emptySet<String>(), stands())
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

    /*
     * The person takes the folder out while photos wait for it, and chooses it again before a run has seen that. Fails if a photo
     * goes up that waited then and that she has deleted from the phone since.
     */
    @Test
    fun aFolderChosenAgainGetsNothingFromBefore() {
        for (day in 1..2) gallery.take("$day", "photo $day", day)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        run()
        server.extraRoutes = inner
        val waiting = vault.keptBackups()
        assertEquals(2, waiting.size)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { emptyList() })
        // What another vault wrote down of one meanwhile brings none back.
        waiting.forEach(PhotoList(app, vault.mirror, vault.api.session.userId)::wait)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(place) })
        gallery.photos -= "2"
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf("1") to emptySet<String>(), there() to server.uploadsHeld)
        assertEquals(3, server.begins.size)
    }

    /*
     * The same while a run goes on: as photos are read, as they are on their way, or just before they become files. Fails if one
     * lands, for she may have deleted it from the phone, or if the next run doesn't begin what is still there.
     */
    @Test
    fun aRunIsForTheChoiceItBeganWith() {
        for (then in listOf("read", "sent", "finished")) {
            for (day in 1..2) gallery.take("$then $day", "photo $day, $then", day)
            val other = launched()
            var again = false
            fun again() {
                if (again) return
                again = true
                for (some in listOf(emptyList(), listOf(place))) assertEquals(BackupSaved.Saved, other.backup.choose("Phone") { some })
                gallery.photos -= "$then 2"
            }
            if (then == "read") gallery.opened = { again() }
            val before = puts.size
            server.beforeAnswer = { method, path ->
                if (then == "sent" && method == "PUT" && !path.endsWith("documents/backup") || then == "finished" && method == "GET" && path.endsWith("documents/backup") && puts.size == before + 2) again()
            }
            assertEquals(then, BackupEnds.Stopped(BackupStop.LATER), run().ends)
            server.beforeAnswer = null
            assertEquals(then, emptySet<String>() to emptyList<BackupSent>(), server.uploadsHeld to vault.keptBackups() + vault.leftBackups())
            assertTrue(then, there().none { it.startsWith(then) })
            run()
            assertEquals(then, listOf("$then 1"), there().filter { it.startsWith(then) })
        }
    }

    /* What may stop a run is read from what the phone stores. Fails if it is read once for every photo there is. */
    @Test
    fun aLongLookSeldomAsksWhetherToStop() {
        for (n in 1..300) gallery.take("$n", "photo $n", n)
        run()
        val reads = gallery.reads
        var asked = 0
        clock += 40L * 86_400_000
        phone.charging = true
        run(check = { asked++ })
        assertTrue("$asked", asked in 1..100)
        // Before one is read it is, each time.
        assertEquals(reads, gallery.reads)
    }

    /* A run was still sending a photo as the folder was taken out and chosen again, and wrote it down only then. Fails if a later one finishes it. */
    @Test
    fun whatIsWrittenDownTooLateIsLetGoOf() {
        gallery.take("1", "a photo", 1)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        run()
        server.extraRoutes = inner
        val list = PhotoList(app, vault.mirror, vault.api.session.userId)
        val waiting = vault.keptBackups().single()
        // Nor is one that was let go of for another reason, whatever is still written down of it.
        list.wait(waiting.copy(left = true))
        list.wait(waiting)
        assertEquals(emptyList<BackupSent>(), vault.keptBackups())
        list.waited(waiting.uploadId)
        for (some in listOf(emptyList(), listOf(place))) assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { some })
        list.wait(waiting)
        gallery.photos.clear()
        assertEquals(BackupEnds.Through, run().ends)
        assertEquals(emptyList<String>() to emptySet<String>(), there() to server.uploadsHeld)
    }

    /* Another folder's photos wait as one is taken out. Fails if those are let go of too. */
    @Test
    fun onlyTheFolderThatIsTakenOutLosesWhatWaits() {
        val other = BackupPlace(server.workspace, server.folder(server.root, "Other"))
        vault.listChildren(server.root)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(place, other) })
        many("first")
        val waiting = vault.keptBackups().size
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { listOf(place) })
        assertEquals(waiting, vault.keptBackups().size)
    }

    /*
     * The backup folder was deleted for good, or lies in the Trash. Fails if the run only says that something couldn't be checked,
     * for it would try for ever and the person never hear that another folder is needed; or if somebody else's 404 says it is gone.
     */
    @Test
    fun aFolderThatIsGoneIsSaidToBe() {
        gallery.take("1", "a photo", 1)
        fun ends(status: Int, code: String?): BackupEnds { away = status to JSONObject().put("message", "Gone.").put("code", code); return run().ends }
        assertEquals(BackupEnds.Stopped(BackupStop.FOLDER_GONE), ends(404, "not-found"))
        assertEquals(BackupEnds.Stopped(BackupStop.TRASH), ends(409, "trashed"))
        assertEquals("a hotel's sign-in page", BackupEnds.Unchecked, ends(404, null))
        assertEquals(BackupEnds.Unchecked, ends(503, null))
        away = null
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
    }

    /* A photo is edited over and over, once before the last edit is there. Fails if two files of the folder can't be told apart by name. */
    @Test
    fun eachEditHasANameOfItsOwn() {
        fun edit(time: Int) { gallery.take("1", "edit $time", 1); gallery.photos["1"] = gallery.photos.getValue("1").copy(second = "$time") }
        gallery.take("1", "a photo", 1)
        gallery.take("0", "another", 0)
        run()
        edit(2)
        // It lands, so that the server doesn't count as down.
        gallery.photos["0"] = gallery.photos.getValue("0").copy(first = "another, edited".toByteArray(), second = "2")
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body -> if (path.last() == "complete-batch") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        run()
        // The server fails for the first one again: its name is known by the phone's list alone.
        val held = vault.keptBackups().single { vault.backupNames(listOf(it)) == listOf("1 (edited).HEIC") }.uploadId
        server.extraRoutes = inner
        server.refusesInBatch = { id -> if (id == held) "unavailable" else null }
        edit(3)
        run()
        server.refusesInBatch = { null }
        run()
        edit(4)
        run()
        val other = Vault(app, vault.api).also { it.listChildren(server.root) }
        assertEquals(listOf("1 (edited 2).HEIC", "1 (edited 3).HEIC", "1 (edited).HEIC", "1.HEIC"), other.listChildren(camera).map { it.name }.filter { it.startsWith("1") }.sorted())
        // Two of one name, as cameras give them, both edited.
        for (id in listOf("3", "4")) { gallery.names[id] = "IMG.HEIC"; gallery.take(id, "photo $id", 3) }
        run()
        for (id in listOf("3", "4")) { gallery.take(id, "edited $id", 3); gallery.photos[id] = gallery.photos.getValue(id).copy(second = "2") }
        run()
        assertEquals(listOf("IMG (edited 2).HEIC", "IMG (edited).HEIC"), Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }.filter { it.startsWith("IMG (") }.sorted())
    }

    /*
     * One turn sends in two goes what the phone has no room for at once, and the first is a file by the second. Fails if an edit
     * then gets that one's name.
     */
    @Test
    fun namesAreKeptForAWholeTurn() {
        for (ordinary in listOf(false, true)) {
            val (old, new) = "1 $ordinary" to "2 $ordinary"
            fun photo(id: String, name: String, text: String, day: Int, mark: String) { gallery.names[id] = "$name.HEIC"; gallery.take(id, "$text $id", day); gallery.photos[id] = gallery.photos.getValue(id).copy(second = mark) }
            photo(old, "IMG $ordinary", "photo", 1, "1")
            if (!ordinary) photo(new, "IMG $ordinary", "photo", 2, "1")
            run()
            photo(old, "IMG $ordinary", "now", 1, "2")
            photo(new, if (ordinary) "IMG $ordinary (edited)" else "IMG $ordinary", "now", 2, "2")
            // The newer one is copied, and then there is no room for the other's copy beside it. One that is new goes with an edit
            // only where there was no room for either as each was read first.
            val both = gallery.reads + 2
            val copies = both + if (ordinary) 3 else 1
            gallery.opened = { if (gallery.reads == copies) phone.room = 0 }
            if (ordinary) phone.room = 0
            onStore = { method -> if (method == "PUT") phone.room = null; null }
            val before = server.begins.size
            assertTrue(run(told = { if (gallery.reads == both) phone.room = null }).standing(BackupStands.IN_HUSHOS).containsAll(listOf(old, new)))
            assertEquals(2, server.begins.size - before)
            val names = Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }
            assertEquals(listOf("IMG $ordinary (edited 2).HEIC", "IMG $ordinary (edited).HEIC"), names.filter { it.startsWith("IMG $ordinary (") }.sorted())
        }
    }

    /* An edit goes before an older photo whose name it would take. Fails if two files get one name. */
    @Test
    fun anEditLeavesTheOthersTheirNames() {
        gallery.names["1"] = "IMG.HEIC"
        gallery.take("1", "a photo", 2)
        run()
        gallery.take("1", "an edit", 2)
        gallery.photos["1"] = gallery.photos.getValue("1").copy(second = "2")
        gallery.names["2"] = "IMG (edited).HEIC"
        gallery.take("2", "another photo", 1)
        // New photos go before edits, but not where there was no room for either.
        phone.room = 0
        assertEquals(setOf("1", "2"), run(told = { if (PhotoRef("1") in it) phone.room = null }).standing(BackupStands.IN_HUSHOS))
        val names = Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }.sorted()
        assertEquals(listOf("IMG (edited 2).HEIC", "IMG (edited).HEIC", "IMG.HEIC"), names)
    }

    /*
     * "Only new ones" is said while a run asks about them, or videos are turned off while it sends some. Fails if one of those
     * goes up all the same, if it is counted still, or if what is there of a large one stays.
     */
    @Test
    fun whatIsLeftOutMeanwhileStaysOut() {
        val target = PhotoTarget(place.space, place.folder, open = false)
        fun list() = PhotoList(app, vault.mirror, server.userId)
        for (id in listOf("1", "2")) gallery.take(id, "photo $id", 1)
        list().keepOlder(target, listOf(PhotoRef("1"), PhotoRef("2")), off = false)
        gallery.opened = { list().answerOlder(target, all = false) }
        assertEquals(emptyMap<PhotoRef, BackupStands>(), run().photos)
        gallery.opened = {}
        assertEquals(0, server.begins.size)
        gallery.photos.clear()
        film("a", "a video, edited later".toByteArray(), 9)
        run()
        assertEquals(1, puts.size)
        film("a", "a video, edited".toByteArray(), 9, "2")
        for (id in listOf("b", "c")) film(id, "video $id".toByteArray(), 5)
        gallery.take("3", "photo 3", 1)
        film("large", video(5), 0)
        var on = true
        onStore = { on = false; null }
        val ran = BackupRun(vault, gallery, place, phone, now = { clock }).run({ gallery.listed() }, videosToo = { on })!!
        assertEquals("the one that was going, and the photo", setOf("b", "3"), ran.standing(BackupStands.IN_HUSHOS))
        assertEquals(setOf(PhotoRef("b"), PhotoRef("3")), ran.photos.keys)
        on = true
        onStore = { method -> if (method == "PUT" && puts.size == 5) on = false; null }
        BackupRun(vault, gallery, place, phone, now = { clock }).run({ gallery.listed().filter { it.photo.id == "large" } }, videosToo = { on })
        assertEquals("the large one stops, and goes", emptySet<String>() to emptyList<BackupSent>(), server.uploadsHeld to vault.largeBackups())
        // With its last part on the way, too: it is none yet.
        on = true
        val from = puts.size
        onStore = { method -> if (method == "PUT" && puts.size == from + 9) on = false; null }
        val files = server.children(camera).size
        BackupRun(vault, gallery, place, phone, now = { clock }).run({ gallery.listed().filter { it.photo.id == "large" } }, videosToo = { on })
        assertEquals("all its parts", from + 9 to false, puts.size to on)
        assertEquals("none of it stays", Triple(files, emptySet<String>(), emptyList<BackupSent>()), Triple(server.children(camera).size, server.uploadsHeld, vault.largeBackups()))
    }

    /*
     * Another device moved the folder to another drive, and the record says so. Fails if what the person left out is forgotten
     * with the old place, or if a folder she chose here herself takes over what she said of another.
     */
    @Test
    fun whatWasLeftOutGoesWithTheFolder() {
        fun at(folder: String) = PhotoTarget(place.space, folder, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        list.keepOlder(at("one"), listOf(PhotoRef("1")), off = true)
        fun follows(folder: String) = assertTrue(list.follows(at(folder), list.goesTo()))
        follows("one")
        follows("two")
        assertEquals(emptyMap<PhotoRef, Boolean>() to mapOf(PhotoRef("1") to true), list.older(at("one")) to list.older(at("two")))
        list.keepOlder(at("three"), emptyList(), off = false)
        follows("three")
        assertEquals(emptyMap<PhotoRef, Boolean>(), list.older(at("three")))
        follows("one")
        assertEquals("back again, by the last word", emptyMap<PhotoRef, Boolean>(), list.older(at("one")))
    }

    /*
     * One choice got no answer, and another device moved the folder to a third place. Fails if anything that was left out in
     * either goes up there, if "ask me" takes the place of "leave it out", or if one the first choice was about stays once the
     * person has chosen again.
     */
    @Test
    fun whatWasLeftOutInEitherStaysOut() {
        fun at(folder: String) = PhotoTarget(place.space, folder, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        val (one, two, three) = listOf("1", "2", "3").map { PhotoRef(it) }
        val none = emptyMap<PhotoRef, Boolean>()
        list.keepOlder(at("a"), listOf(one, two), off = true)
        list.chose(at("a"))
        list.keepOlder(at("b"), listOf(two, three), off = false)
        // The record says "a" yet: nothing is touched.
        assertTrue(list.follows(at("a"), list.goesTo()))
        assertEquals(mapOf(one to true, two to true) to mapOf(two to false, three to false), list.older(at("a")) to list.older(at("b")))
        assertTrue(list.follows(at("c"), list.goesTo()))
        assertEquals(mapOf(one to true, two to true, three to false), list.older(at("c")))
        assertEquals(none, list.older(at("a")))
        // Another choice takes the place of one that never came to be.
        list.keepOlder(at("b"), listOf(one), off = false)
        list.keepOlder(at("d"), listOf(two), off = false)
        assertEquals(none, list.older(at("b")))
        list.chose(at("c"))
        assertEquals(none to 3, list.older(at("d")) to list.older(at("c")).size)
    }

    /*
     * The person chooses another folder, and before the answer comes another device moves the first one twice. Fails if the choice
     * comes to be without what it was about, or if one that she said yes to since is asked about again.
     */
    @Test
    fun aChoiceOnItsWayKeepsItsList() {
        fun at(folder: String) = PhotoTarget(place.space, folder, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        val (one, two) = listOf("1", "2").map { PhotoRef(it) }
        list.keepOlder(at("a"), listOf(one), off = true)
        list.chose(at("a"))
        list.keepOlder(at("b"), listOf(one, two), off = false)
        assertTrue(list.follows(at("c"), list.goesTo()))
        assertEquals(mapOf(one to true, two to false), list.older(at("c")))
        list.notOlder(at("c"), listOf(two))
        assertTrue(list.follows(at("e"), list.goesTo()))
        assertEquals(mapOf(one to true), list.older(at("e")))
        list.chose(at("b"))
        assertEquals(mapOf(one to false, two to false) to "${place.space.lowercase()} b", list.older(at("b")) to list.goesTo())
    }

    /*
     * The folder is moved to one that was chosen here before. Fails if a photo that was switched off in either is only asked about
     * there, for "Back up all" would take it; or if one that list doesn't name, and may have had a yes, is left out without a word.
     */
    @Test
    fun whatIsSwitchedOffStaysOffWhereItIsMovedTo() {
        fun at(folder: String) = PhotoTarget(place.space, folder, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        val (one, two) = listOf("1", "2").map { PhotoRef(it) }
        list.keepOlder(at("c"), listOf(one), off = false)
        list.chose(at("c"))
        list.keepOlder(at("a"), listOf(one, two), off = true)
        list.chose(at("a"))
        assertTrue(list.follows(at("c"), list.goesTo()))
        assertEquals(mapOf(one to true, two to false), list.older(at("c")))
        // And the other way round: asked about where it came from, off where it goes.
        list.keepOlder(at("d"), listOf(one), off = true)
        list.chose(at("d"))
        list.keepOlder(at("e"), listOf(one), off = false)
        list.chose(at("e"))
        assertTrue(list.follows(at("d"), list.goesTo()))
        assertEquals(mapOf(one to true), list.older(at("d")))
    }

    /*
     * What was read of the record is older than a choice the person made meanwhile. Fails if what she said of the new folder is
     * moved back to the old one.
     */
    @Test
    fun aRecordReadTooEarlyMovesNothing() {
        fun at(folder: String) = PhotoTarget(place.space, folder, open = false)
        val list = PhotoList(app, vault.mirror, server.userId)
        list.chose(at("a"))
        val was = list.goesTo()
        list.keepOlder(at("b"), listOf(PhotoRef("1")), off = true)
        list.chose(at("b"))
        assertTrue(!list.follows(at("a"), was))
        assertEquals(mapOf(PhotoRef("1") to true) to "${place.space.lowercase()} b", list.older(at("b")) to list.goesTo())
    }

    /*
     * The person takes it back in the middle of a photo: as it is read, as it is copied, as it gets its room at the server, or while an address is
     * waited for. Fails if the next step is taken all the same, whichever it is: it is read on, the server hears of it, or gets its
     * bytes.
     */
    @Test
    fun eachStepOfAPhotoIsAskedAbout() {
        val steps = listOf("read" to "a video".toByteArray(), "copied" to "a third".toByteArray(), "begun" to "another".toByteArray(), "address" to video(3))
        for ((step, bytes) in steps) for (no in listOf("off", "mobile data", "locked", "signed out", "videos")) {
            val how = "$step, $no"
            film(how, bytes + how.toByteArray(), 1)
            var (said, locked, on) = Triple(false, false, true)
            fun take() = BackupRun(vault, gallery, place, phone, now = { clock }).run({ gallery.listed() }, check = { if (locked) throw JobStopped() }, videosToo = { on })
            if (step == "address") {
                // Its addresses are asked for only as it goes on.
                onStore = { method -> if (method == "PUT") locked = true; null }
                assertThrows(how, JobStopped::class.java) { take() }
                onStore = { null }
                locked = false
                vault = launched()
            }
            phone.state = phone.state.copy(costly = true)
            phone.mobileData = true
            val other = launched()
            fun takenBack() {
                if (said) return
                said = true
                when (no) {
                    "off" -> for (some in listOf(emptyList(), listOf(place))) assertEquals(BackupSaved.Saved, other.backup.choose("Phone") { some })
                    "mobile data" -> phone.mobileData = false
                    "locked" -> locked = true
                    "signed out" -> vault.close()
                    "videos" -> on = false
                }
            }
            val (begins, reads, sent) = Triple(server.begins.size, gallery.reads, puts.size)
            if (step == "read" || step == "copied") gallery.opened = { if (gallery.reads == reads + if (step == "read") 1 else 2) takenBack() }
            server.beforeAnswer = { method, path -> if (step == "begun" && path.endsWith("begin-batch") || step == "address" && method == "GET" && path.endsWith("/parts")) takenBack() }
            runCatching { take() }
            assertTrue(how, said)
            // A sign-out ends the request, and the server goes on with it by itself.
            if (step == "begun") (System.nanoTime() + 20_000_000_000).let { end -> while (server.begins.size == begins && System.nanoTime() < end) Thread.sleep(5) }
            if (step == "read") assertEquals(how, reads + 1, gallery.reads)
            assertEquals(how, begins + if (step == "begun") 1 else 0, server.begins.size)
            assertEquals(how, sent, puts.size)
            // What it left is for the next one.
            server.beforeAnswer = null
            gallery.opened = {}
            locked = false
            on = true
            phone.state = phone.state.copy(costly = false)
            phone.mobileData = false
            vault = launched()
            assertEquals(how, setOf(how), take()!!.standing(BackupStands.IN_HUSHOS))
            assertEquals(how, emptySet<String>(), server.uploadsHeld)
            gallery.photos.clear()
            server.forgetBytes()
        }
    }

    /* The app is locked in the middle of reading a photo. Fails if it is read to its end, whichever reading that is. */
    @Test
    fun nothingIsReadOnBehindTheLock() {
        var locked = false
        gallery.take("1", ByteArray(6 shl 20) { (it * 7 + (it ushr 9)).toByte() }, 1)
        // Its hash is taken first, and then it is copied: seven pieces each, and the end.
        for (first in listOf(2, 10)) {
            gallery.pieces = 0
            gallery.given = { if (it == first) locked = true }
            assertThrows(JobStopped::class.java) { run(check = { if (locked) throw JobStopped() }) }
            assertTrue("${gallery.pieces} after $first", gallery.pieces <= first + 1)
            locked = false
        }
        assertEquals(0, server.begins.size)
    }

    /*
     * The person takes it back in the middle of reading a video, to compare it or to copy it. Fails if it is read to its end, or if a
     * picture beside it stays behind because videos are off.
     */
    @Test
    fun nothingIsReadOnOnceItMayNotBe() {
        for (no in listOf("off", "mobile data", "videos")) for (piece in listOf(2, 10)) {
            val how = "$no at $piece"
            // Seven pieces to compare it, and seven more to copy it; an end each.
            film(how, ByteArray(6 shl 20) { (it * 7 + (it ushr 9) + piece + no.length).toByte() }, 2)
            phone.state = phone.state.copy(costly = true)
            phone.mobileData = true
            var on = true
            var read = 0
            gallery.pieces = 0
            gallery.given = {
                if (gallery.asked.last() == how) read++
                if (read == piece && gallery.asked.last() == how) when (no) {
                    "off" -> launched().let { other -> for (some in listOf(emptyList(), listOf(place))) assertEquals(BackupSaved.Saved, other.backup.choose("Phone") { some }) }
                    "mobile data" -> phone.mobileData = false
                    else -> on = false
                }
            }
            gallery.take("beside $how", "a photo, $how", 1)
            val begins = server.begins.size
            val ran = BackupRun(vault, gallery, place, phone, now = { clock }).run({ gallery.listed() }, videosToo = { on })!!
            assertTrue("$how: $read", read in piece..piece + 1)
            when (no) {
                "off" -> assertEquals(how, BackupEnds.Stopped(BackupStop.LATER) to begins, ran.ends to server.begins.size)
                "mobile data" -> assertEquals(how, BackupEnds.Held(BackupHold.COSTLY) to begins, ran.ends to server.begins.size)
                else -> assertEquals(how, BackupEnds.Through to mapOf(PhotoRef("beside $how") to BackupStands.IN_HUSHOS), ran.ends to ran.photos)
            }
            gallery.given = {}
            gallery.photos.clear()
            vault = launched()
        }
    }

    // Large videos: sent in parts, straight from the phone's library.

    /* 65 MB and a little, no two parts alike. */
    private fun video(seed: Int) = ByteArray((65 shl 20) + 5) { (it * 31 + (it ushr 12) * seed).toByte() }
    private fun film(id: String, bytes: ByteArray, day: Int, mark: String = "1") {
        gallery.names[id] = "$id.MOV"
        gallery.take(id, bytes, day)
        gallery.photos[id] = gallery.photos.getValue(id).copy(second = mark)
    }
    /* Whether that is the one file of its name in HushOS, byte for byte, as another device reads it. */
    private fun landed(name: String, video: ByteArray): Boolean {
        val other = Vault(app, vault.api).also { it.listChildren(server.root) }
        val file = other.listChildren(camera).single { it.name == name }
        var at = 0
        var same = true
        other.readThrough(file, file.node.currentVersion!!.id) { piece ->
            same = same && at + piece.size <= video.size && java.util.Arrays.equals(piece, 0, piece.size, video, at, at + piece.size)
            at += piece.size
        }
        return same && at == video.size
    }
    /* Lets so many parts through, and then the phone is on mobile data. */
    private fun stopAfter(parts: Int) {
        phone.state = phone.state.copy(costly = false)
        var sent = 0
        onStore = { method -> if (method == "PUT" && ++sent == parts) phone.state = phone.state.copy(costly = true); null }
    }
    private fun goesOn() { phone.state = phone.state.copy(costly = false); onStore = { null } }

    /*
     * The phone stops a run after every part of a large video, and starts the app anew each time. Fails if a part is sent twice,
     * if it is begun again, read whole again or copied to the phone, if it shows before it is whole, or if other bytes land.
     */
    @Test
    fun aLargeVideoGoesOnWhereItStopped() {
        val video = video(1)
        film("1", video, 1)
        var rounds = 0
        while (there().isEmpty()) {
            assertTrue("it gets no further", ++rounds < 20)
            stopAfter(1)
            val held = onStore
            onStore = { method -> assertEquals(emptyList<String>(), app.cacheDir.list().orEmpty().filter { it.startsWith("copy-") }); held(method) }
            vault = launched()
            val ran = run()
            assertEquals(1, server.begins.size)
            if (there().isEmpty()) assertEquals(BackupEnds.Held(BackupHold.COSTLY), ran.ends)
        }
        val parts = server.begins.single().getLong("chunkCount").toInt()
        assertEquals("a part went twice", parts, puts.size)
        assertEquals(parts, puts.distinct().size)
        assertTrue(landed("1.MOV", video))
        goesOn()
        // Once for its hashes, for its picture and for what it says of itself; then once a run.
        assertEquals(parts + 2, gallery.reads)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(emptySet<String>() to parts, server.uploadsHeld to puts.size)
    }

    /*
     * A video is cut after some of its parts were sent. Fails if what lands is the beginning of one and the end of the other, or if
     * the cut one isn't sent.
     */
    @Test
    fun aVideoCutWhileItIsSentLandsWhole() = cut("2")

    /* The same in a folder whose dates and sizes don't show it: only its bytes do, as the last part comes up. */
    @Test
    fun aVideoCutBehindTheLibrarysBackLandsWhole() = cut("1")

    private fun cut(mark: String) {
        val video = video(1)
        film("1", video, 1)
        stopAfter(3)
        assertEquals(BackupEnds.Held(BackupHold.COSTLY), run().ends)
        video[video.size - 1]++
        film("1", video, 1, mark)
        goesOn()
        vault = launched()
        run()
        assertEquals("the old one holds room", emptySet<String>(), server.uploadsHeld)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("1.MOV", video))
        assertEquals(listOf(2, 1) to emptySet<String>(), listOf(server.begins.size, there().size) to server.uploadsHeld)
    }

    /* The same while it is sent, and the run looks once more. Fails if that look goes by what was read of the old one: it would be sent again and again. */
    @Test
    fun aVideoCutUnderTheRunGoesInTheSameRun() {
        val video = video(9)
        film("1", video, 1)
        var sent = 0
        onStore = { method -> if (method == "PUT" && ++sent == 3) video[video.size - 1]++; null }
        var came = false
        assertEquals(setOf("1"), run(newer = { !came && sent >= 3 && server.uploadsHeld.isEmpty().also { came = it } }).standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("1.MOV", video))
        assertEquals(2, server.begins.size)
    }

    /* While a video is read somebody is let into the folder, and the person says yes to that. Fails if it goes by a look that took the folder for hers alone. */
    @Test
    fun aLargeVideoGoesByALookOfItsOwnOnceOthersCanOpenTheFolder() {
        film("1", video(9), 1)
        gallery.opened = {
            gallery.opened = {}
            share()
            val other = launched()
            assertEquals(BackupSaved.Saved, other.backup.answer(other.backup.check(listOf(com.hushos.app.data.vault.BackupSpot(place))).question!!))
        }
        assertEquals(BackupEnds.Stopped(BackupStop.LATER), run().ends)
        assertEquals(0, server.begins.size)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
    }

    /*
     * Fails if a video goes on that isn't on the phone any more or that HushOS has by now, or one for a folder that was taken out,
     * also if it is chosen again since; and if one the phone can't open its own notes of waits for ever.
     */
    @Test
    fun whatIsLeftOfALargeVideoIsLetGoOf() {
        for ((at, how) in listOf("deleted", "there by now", "taken out", "another instead", "chosen again", "lost", "taken out as it is sent").withIndex()) {
            val video = video(10 + at)
            film(how, video, 1)
            stopAfter(2)
            run()
            assertEquals(how, 1, server.uploadsHeld.size)
            goesOn()
            if (how == "deleted") {
                // Left out only for now, it is still there.
                gallery.unfinished += how
                run()
                gallery.unfinished.clear()
                assertEquals(1, server.uploadsHeld.size)
                gallery.photos -= how
            }
            if (how == "there by now") {
                val file = java.io.File.createTempFile("video", null).apply { writeBytes(video) }
                launched().upload(file, "theirs.MOV", "video/quicktime", camera, null)
                file.delete()
            }
            if (how == "lost") vault.largeBackups().single().let { PhotoList(app, vault.mirror, vault.api.session.userId).wait(it.copy(sealed = "AAAA")) }
            val elsewhere = if (how == "another instead") BackupPlace(server.workspace, server.folder(server.root, "Another")) else null
            if (elsewhere != null) { vault.backup.choose("Phone") { listOf(elsewhere) }; gallery.photos.clear() }
            if (how == "taken out" || how == "chosen again") vault.backup.choose("Phone") { emptyList() }
            if (how == "chosen again") vault.backup.choose("Phone") { listOf(place) }
            if (how == "taken out as it is sent") {
                val other = launched()
                server.beforeAnswer = { method, _ -> if (method == "PUT") { server.beforeAnswer = null; other.backup.choose("Phone") { emptyList() } } }
            }
            val before = puts.size
            run(elsewhere ?: place)
            server.beforeAnswer = null
            if (how == "chosen again" || how == "lost") {
                if (how == "lost") run()
                assertTrue("begun anew", how in there())
                assertTrue(landed("$how.MOV", video))
            } else {
                assertTrue("$how: ${puts.size - before} more", puts.size - before <= if (how == "taken out as it is sent") 1 else 0)
                assertTrue(how, how !in there())
            }
            assertEquals(how, emptySet<String>() to emptyList<BackupSent>(), server.uploadsHeld to vault.largeBackups())
            vault.backup.choose("Phone") { listOf(place) }
            gallery.photos.clear()
        }
    }

    /*
     * Another than HushOS answers in its place, or HushOS with something else than what was asked for. Fails if that costs the
     * parts that are there, for only HushOS says that it has them no longer; or if the same is asked again and again.
     */
    @Test
    fun anAnswerThatIsNoneCostsNoPart() {
        fun parts(vararg numbers: Int) = 200 to JSONObject().put("parts", JSONArray(numbers.map { JSONObject().put("partNumber", it).put("url", "https://drive.test/none/$it") }))
        val answers = listOf(404 to JSONObject(), 409 to JSONObject(), 409 to JSONObject().put("code", "busy").put("message", "Not now."),
            502 to JSONObject().put("code", "conflict").put("message", "A page of its own."), parts(), parts(1), parts(103, 104))
        for ((at, answer) in answers.withIndex()) {
            val video = video(30 + at)
            film("$at", video, at)
            val before = server.begins.size
            stopAfter(2)
            run()
            goesOn()
            val inner = server.extraRoutes!!
            var asked = 0
            server.extraRoutes = { method, path, query, body -> if (method == "GET" && path.last() == "parts") answer.also { check(++asked < 100) { "asked for ever" } } else inner(method, path, query, body) }
            run()
            assertEquals("$answer", 1, server.uploadsHeld.size)
            server.extraRoutes = inner
            assertTrue("$at" in run().standing(BackupStands.IN_HUSHOS))
            assertEquals(before + 1 to puts.distinct().size, server.begins.size to puts.size)
            assertTrue(landed("$at.MOV", video))
            gallery.photos.clear()
            server.forgetBytes()
        }
    }

    /* The server kept it no longer. Fails if the video waits for ever for the rest of it, or lands without its beginning. */
    @Test
    fun aLargeVideoTheServerGaveUpGoesFromItsBeginning() {
        for (says in listOf("gone", "expired", "conflict")) {
            film(says, video(says.length), 1)
            stopAfter(2)
            run()
            val before = server.begins.size
            val inner = server.extraRoutes!!
            if (says == "gone") vault.api.abortUpload(server.uploadsHeld.single(), server.workspace)
            else server.extraRoutes = { method, path, query, body ->
                if (method == "GET" && path.last() == "parts") 409 to JSONObject().put("code", says).put("message", "This upload takes no more.").also { server.extraRoutes = inner } else inner(method, path, query, body)
            }
            goesOn()
            run()
            assertTrue(says in run().standing(BackupStands.IN_HUSHOS))
            assertEquals(before + 1, server.begins.size)
            assertTrue(landed("$says.MOV", video(says.length)))
            gallery.photos.clear()
            server.forgetBytes()
        }
    }

    /*
     * The first reading breaks off at its end, and nobody says so but the length the library gives, if it gives one. Fails if a
     * video lands without its end, here or in the next run, or if it never goes.
     */
    @Test
    fun aVideoThatWasReadHalfLandsWhole() {
        for (size in listOf(true, false)) {
            val video = video(if (size) 40 else 41)
            film("$size", video, 1)
            gallery.sizes = size
            gallery.reads = 0
            gallery.short = { if (it == 1) 1000 else 0 }
            val before = server.begins.size
            assertTrue("$size" !in run().standing(BackupStands.IN_HUSHOS))
            assertEquals(before + (if (size) 0 else 1) to emptySet<String>(), server.begins.size to server.uploadsHeld)
            assertTrue("$size" in run().standing(BackupStands.IN_HUSHOS))
            assertTrue(landed("$size.MOV", video))
            gallery.photos.clear()
            server.forgetBytes()
        }
    }

    /*
     * Two folders are backed up to one place, each with a large video. Fails if a run of one lets go of the other's, or sends a
     * third time what one of them has begun.
     */
    @Test
    fun aLargeVideoOfAnotherPickedFolderIsLeftAlone() {
        val first = video(42)
        val second = video(43)
        film("1", first, 1)
        stopAfter(2)
        run()
        goesOn()
        gallery.source = "another folder"
        gallery.photos.clear()
        run()
        assertEquals(1, server.uploadsHeld.size)
        film("3", second, 1)
        stopAfter(2)
        run()
        assertEquals(2, server.uploadsHeld.size)
        goesOn()
        assertEquals(setOf("3"), run().standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("3.MOV", second))
        // The first one is in this folder, too. Stopped once more, it is this folder's from now on.
        film("2", first, 2)
        stopAfter(1)
        run()
        gallery.source = "the phone"
        gallery.photos.clear()
        goesOn()
        run()
        assertEquals("the first folder let go of it", 1, server.uploadsHeld.size)
        gallery.source = "another folder"
        film("2", first, 2)
        assertEquals(setOf("2"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(Triple(2, emptySet<String>(), puts.distinct().size), Triple(server.begins.size, server.uploadsHeld, puts.size))
    }

    /*
     * The app is stopped in the first part of one of three. Fails if any other was read before that one was sent: a phone that has
     * many would read them all each time, and send none. The same once a month, when each photo is read again.
     */
    @Test
    fun eachLargeVideoIsReadRightBeforeItGoes() {
        for (day in 1..3) film("film $day", video(50 + day), day)
        gallery.take("photo", "a photo", 0)
        gallery.exact = false
        stopAfter(2)
        assertEquals(BackupEnds.Held(BackupHold.COSTLY), run().ends)
        assertEquals(setOf("photo", "film 3"), gallery.asked.toSet())
        goesOn()
        assertEquals(4, run(told = { server.forgetBytes() }).standing(BackupStands.IN_HUSHOS).size)
        clock += 31 * 86_400_000L
        phone.charging = true
        gallery.take("new", "just taken", 9)
        gallery.asked.clear()
        assertEquals(5, run().standing(BackupStands.IN_HUSHOS).size)
        assertEquals(listOf("film 1", "film 2", "film 3"), gallery.asked.takeLast(3))
        assertEquals(3 to 5, gallery.asked.count { it.startsWith("film") } to server.begins.size)
    }

    /*
     * The month is over for the large videos that are there. Fails if one is read on the battery, if one that the app was stopped in
     * counts as read or is read then as any other, or if those that were read are read a second time. Nor may one that couldn't be
     * read, or an edit that was found and not sent, wait for another month.
     */
    @Test
    fun largeVideosAreReadAgainOnlyOnTheCharger() {
        for (day in 1..3) film("film $day", video(60 + day), day)
        gallery.exact = false
        assertEquals(3, run(told = { server.forgetBytes() }).standing(BackupStands.IN_HUSHOS).size)
        clock += 31 * 86_400_000L
        fun read(charging: Boolean): List<String> {
            phone.charging = charging
            gallery.asked.clear()
            try { run() } catch (_: CancellationException) {}
            return gallery.asked.toList()
        }
        gallery.opened = { phone.charging = false }
        assertEquals(listOf("film 1"), read(true))
        gallery.opened = {}
        assertEquals(emptyList<String>(), read(false))
        gallery.opened = { throw CancellationException() }
        assertEquals(listOf("film 2"), read(true))
        gallery.opened = {}
        assertEquals(emptyList<String>(), read(false))
        assertEquals(listOf("film 2", "film 3"), read(true))
        assertEquals(emptyList<String>(), read(true))
        assertEquals(3, server.begins.size)
        server.forgetBytes()
        gallery.broken += "film 2"
        val edit = video(63).also { it[5] = (it[5] + 1).toByte() }
        film("film 3", edit, 3)
        clock += 31 * 86_400_000L
        onStore = { method -> if (method == "PUT") 400 else null }
        assertEquals("film 1", read(true).first())
        onStore = { null }
        gallery.broken.clear()
        assertTrue("film 2" in read(false))
        assertTrue(landed("film 3 (edited).MOV", edit))
    }

    /*
     * Half of a large video is there when it is edited and keeps its size and date. Fails if the month's reading takes what was read as
     * it was begun for the video of today: the old one lands and the edit is called backed up. `broken`: that reading can't be done,
     * and the next one of any kind makes up for it.
     */
    @Test
    fun anEditOfAVideoThatIsPartlyThereIsFound() {
        for (broken in listOf(false, true)) {
            val (id, old) = "film $broken" to video(if (broken) 72 else 71)
            gallery.exact = false
            phone.charging = true
            run()
            film(id, old, 1)
            stopAfter(2)
            run()
            goesOn()
            val edit = old.copyOf().also { it[5] = (it[5] + 1).toByte() }
            film(id, edit, 1)
            clock += 31 * 86_400_000L
            if (broken) onStore = { method -> if (method == "PUT") { gallery.broken += id; 400 } else null }
            run()
            goesOn()
            gallery.broken.clear()
            if (broken) run()
            assertEquals(setOf(id), run().standing(BackupStands.IN_HUSHOS))
            assertTrue("$broken", landed(if (broken) "$id.MOV" else "$id (edited).MOV", edit))
            gallery.photos.clear()
            server.forgetBytes()
        }
    }

    /*
     * The same, and the server puts off making a file of it once every part is there. The month's reading of it fails, and it lands
     * with a photo that is taken next. Fails if it lands with what was read of it before, and that counts for the edit.
     */
    @Test
    fun aVideoThatLandsLateDoesNotSpeakForTheEdit() {
        gallery.exact = false
        phone.charging = true
        run()
        val old = video(75)
        film("1", old, 1)
        stopAfter(2)
        run()
        goesOn()
        val large = server.uploadsHeld.single()
        val edit = old.copyOf().also { it[5] = (it[5] + 1).toByte() }
        film("1", edit, 1)
        clock += 31 * 86_400_000L
        for (id in listOf("a", "b")) gallery.take(id, "photo $id", 2)
        // One of the photos waits first, or the video alone put off would end the run.
        val putOff = ArrayList<String>()
        server.refusesInBatch = { id ->
            if (id !in server.uploadsHeld || id in putOff || putOff.size == 2 || (id == large) != (putOff.size == 1)) null
            else "unavailable".also { putOff += id; if (id == large) gallery.broken += "1" }
        }
        var asked = 0
        val ran = run(newer = {
            if (putOff.size == 2 && ++asked == 2) { gallery.take("new", "just taken", 9); gallery.broken.clear(); true } else false
        })
        assertEquals(setOf("1", "a", "b", "new"), ran.standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("1.MOV", old))
        assertTrue(landed("1 (edited).MOV", edit))
    }

    /* The first round is stopped once one of two large videos is there, and that one is edited before the next. Fails if the month begins only with the round's end: the edit would wait for another. */
    @Test
    fun theMonthBeginsBeforeTheFirstLargeVideoGoes() {
        gallery.exact = false
        film("1", video(78), 1)
        val edit = video(77)
        film("2", edit.copyOf(), 2)
        assertThrows(CancellationException::class.java) { run(check = { if (server.uploadsHeld.isEmpty() && puts.isNotEmpty()) throw CancellationException() }) }
        assertEquals(listOf("2"), there())
        edit[5] = (edit[5] + 1).toByte()
        film("2", edit, 2)
        clock += 31 * 86_400_000L
        phone.charging = true
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("2 (edited).MOV", edit))
    }

    /*
     * Two picked folders have one large video in common. Half of it is there when it can't be opened through the second any more.
     * Fails if a run of that one lets go of what the first has sent.
     */
    @Test
    fun aLargeVideoGoneFromOneFolderStaysOfTheOther() {
        for (unmarked in listOf(false, true)) {
            val name = "film $unmarked"
            val video = video(if (unmarked) 82 else 81)
            film(name, video, 1)
            stopAfter(2)
            run()
            goesOn()
            val begins = server.begins.size
            gallery.source = "another folder"
            gallery.unmarked = unmarked
            gallery.vanished += name
            run()
            assertEquals("$unmarked", 1, server.uploadsHeld.size)
            gallery.source = "the phone"
            gallery.vanished.clear()
            assertEquals(setOf(name), run().standing(BackupStands.IN_HUSHOS))
            assertEquals(begins, server.begins.size)
            assertTrue(landed("$name.MOV", video))
            gallery.photos.clear()
            server.forgetBytes()
        }
    }

    /* A large video is edited, and gone for a moment as the month's reading comes to it. Fails if the old mark speaks for the edit once it is back. */
    @Test
    fun aLargeVideoThatComesBackIsRead() {
        gallery.exact = false
        val edit = video(80)
        film("1", edit.copyOf(), 1)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        edit[5] = (edit[5] + 1).toByte()
        film("1", edit, 1)
        clock += 31 * 86_400_000L
        phone.charging = true
        gallery.vanished += "1"
        run()
        gallery.vanished.clear()
        phone.charging = false
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("1 (edited).MOV", edit))
    }

    /* The month's reading finds other bytes, and then HushOS doesn't answer. Fails if the next run, on the battery, takes the edit for what was sent. */
    @Test
    fun anEditFoundWithoutAnAnswerStaysDue() {
        gallery.exact = false
        val edit = video(76)
        film("1", edit.copyOf(), 1)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        edit[5] = (edit[5] + 1).toByte()
        film("1", edit, 1)
        clock += 31 * 86_400_000L
        phone.charging = true
        val inner = server.extraRoutes!!
        var down = false
        gallery.opened = { down = true }
        server.extraRoutes = { method, path, query, body -> if (down && path.last() == "changes") 503 to JSONObject().put("message", "Down.") else inner(method, path, query, body) }
        assertEquals(BackupEnds.Stopped(BackupStop.LATER), run().ends)
        gallery.opened = {}
        down = false
        phone.charging = false
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertTrue(landed("1 (edited).MOV", edit))
    }

    /* A video whose length the library doesn't give is edited, and an older one that has the name of that edit still waits for its turn. Fails if two files get one name. */
    @Test
    fun anEditLeavesAVideoThatWaitsItsName() {
        gallery.sizes = false
        gallery.names["1"] = "IMG.MOV"
        gallery.take("1", "a video", 2)
        run()
        gallery.take("1", "an edit", 2)
        gallery.photos["1"] = gallery.photos.getValue("1").copy(second = "2")
        gallery.names["2"] = "IMG (edited).MOV"
        gallery.take("2", "another video", 1)
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        val names = Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }.sorted()
        assertEquals(listOf("IMG (edited 2).MOV", "IMG (edited).MOV", "IMG.MOV"), names)
    }

    /*
     * Real folders as Android's picker gives them, one of them inside another. Fails if two files of the same name count as one, if one
     * that is in two of them is read or sent twice, if going from one folder to the next makes the phone forget what it sent, or if
     * another file under an old path isn't noticed.
     */
    @Test
    fun twoPickedFoldersShareOnlyWhatIsInBoth() {
        val storage = Robolectric.buildContentProvider(PickedFolderTest.Storage::class.java).create("photos.test").get()
        fun entry(id: String, within: String?, mime: String, bytes: String, modified: Long?) { storage.entries[id] = PickedFolderTest.Storage.Entry(within, mime, bytes, bytes.length.toLong(), modified) }
        for ((id, within) in listOf("dcim" to null, "dcim/camera" to "dcim", "pictures" to null)) entry(id, within, Document.MIME_TYPE_DIR, "", 1)
        fun file(id: String, bytes: String, modified: Long?) = entry(id, id.substringBeforeLast('/'), "image/jpeg", bytes, modified)
        file("dcim/camera/1.jpg", "one", 7)
        file("dcim/2.jpg", "two", 7)
        file("pictures/1.jpg", "six", 7)
        val list = PhotoList(vault.context, vault.mirror, vault.api.session.userId)
        /* How many files its run read, and sent. */
        fun run(tree: String): Pair<Int, Int> {
            val folder = PickedFolder(app.contentResolver, DocumentsContract.buildTreeDocumentUri("photos.test", tree), list::keyed)
            val (opened, sent) = storage.opened to puts.size
            assertEquals(BackupEnds.Through, BackupRun(vault, folder, place, phone, now = { clock }).run({ folder.photos {} })!!.ends)
            return storage.opened - opened to puts.size - sent
        }
        assertEquals(2, run("dcim").second)
        assertEquals(0 to 0, run("dcim/camera"))
        assertEquals(1, run("pictures").second)
        for (tree in listOf("dcim", "pictures", "dcim/camera")) assertEquals(tree, 0 to 0, run(tree))
        // Another file under an old path: of another date, and of none at all.
        file("dcim/camera/1.jpg", "ten", 8)
        assertEquals(1, run("dcim").second)
        assertEquals(0 to 0, run("dcim/camera"))
        file("pictures/1.jpg", "red", null)
        assertEquals(1, run("pictures").second)
        assertEquals(5, server.children(camera).size)
    }

    /* A large video was read, the server didn't begin it, and a photo is taken. Fails if the run reads all of it a second time to look at it again. */
    @Test
    fun aLargeVideoThatCouldNotGoIsNotReadTwice() {
        film("1", video(74), 1)
        val reads = ArrayList<Int>()
        var came = false
        server.refusesInBatch = { _ ->
            reads += gallery.reads
            if (reads.size == 1) "conflict" else null
        }
        val ran = run(newer = { (reads.size == 1 && !came).also { if (it) came = true } })
        assertEquals(setOf("1"), ran.standing(BackupStands.IN_HUSHOS))
        // For its hashes and for its picture; the second time only for its picture.
        assertEquals(listOf(2, 3), reads.take(2))
    }

    /* The library has one large video twice. Fails if it goes up twice, or if the second is said to wait once the first is there. */
    @Test
    fun aLargeVideoTheLibraryHasTwiceGoesOnce() {
        for (id in listOf("1", "2")) film(id, video(44), 1)
        assertEquals(setOf("1", "2"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(1, server.begins.size)
    }

    /* Somebody is let into the folder while a large video is sent. Fails if it goes on for longer than it may before the person was asked, or if what is there is given up. */
    @Test
    fun aLargeVideoWaitsOnceOthersCanOpenTheFolder() {
        val video = video(45)
        film("1", video, 1)
        onStore = { method -> if (method == "PUT" && shares.isEmpty()) share(); null }
        val ends = run(agreedFor = 2).ends
        assertEquals(2 to 1, puts.size to server.uploadsHeld.size)
        assertEquals(BackupSaved.Saved, vault.backup.answer((ends as BackupEnds.Asks).question!!))
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(1 to puts.distinct().size, server.begins.size to puts.size)
        assertTrue(landed("1.MOV", video))
    }

    /* Fails if photos wait behind a large video: the older ones, or one that is taken while it is sent. */
    @Test
    fun aLargeVideoHoldsUpNoPhoto() {
        film("film", video(4), 60)
        for (day in 1..55) gallery.take("$day", "photo $day", day)
        var came = false
        val order = ArrayList<String>()
        val ran = run(newer = {
            if (!came && puts.size == 55 + 3) { came = true; gallery.take("new", "just taken", 61); true } else false
        }, told = { some -> order += some.filterValues { it == BackupStands.IN_HUSHOS }.keys.map { it.id } })
        assertEquals(gallery.photos.keys, ran.standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf("new", "film"), order.takeLast(2))
        assertEquals(2 + 55, server.begins.size)
        assertEquals(puts.size, puts.distinct().size)
    }

    /* Half of a video is there as a newer one is taken. Fails if that one is begun before the first is whole: neither might get there in time. */
    @Test
    fun aLargeVideoThatIsBegunGoesFirst() {
        film("1", video(7), 1)
        stopAfter(2)
        run()
        film("2", video(8), 2)
        goesOn()
        run()
        assertEquals(setOf("1", "2"), there().toSet())
        val (first, second) = server.begins.map { it.getJSONObject("node").getString("id") }
        assertTrue("the first landed before the second", server.node(first).changeSeq < server.node(second).changeSeq)
    }

    /* An edit of a large video is on its way as another photo of its name is edited. Fails if both get one name. */
    @Test
    fun aLargeVideoOnItsWayHasItsName() {
        film("1", video(5), 1)
        gallery.names["1"] = "IMG.MOV"
        run()
        film("1", video(6), 1, "2")
        gallery.names["1"] = "IMG.MOV"
        stopAfter(1)
        run()
        gallery.names["2"] = "IMG.HEIC"
        gallery.take("2", "a photo", 2)
        stopAfter(1)
        run()
        gallery.take("2", "an edit", 2)
        gallery.photos["2"] = gallery.photos.getValue("2").copy(second = "2")
        goesOn()
        run()
        val names = Vault(app, vault.api).also { it.listChildren(server.root) }.listChildren(camera).map { it.name }.sorted()
        assertEquals(listOf("IMG (edited 2).HEIC", "IMG (edited).MOV", "IMG.HEIC", "IMG.MOV"), names)
    }

    /* The library names every photo twice. Fails if one goes up twice, or is said to wait. */
    @Test
    fun whatTheLibraryNamesTwiceGoesOnce() {
        gallery.doubled = true
        for (day in 1..60) gallery.take("$day", "photo $day", day)
        val told = ArrayList<Map<PhotoRef, BackupStands?>>()
        assertEquals(60, run(told = { told += it }).standing(BackupStands.IN_HUSHOS).size)
        assertEquals(60 to 60, server.begins.size to gallery.reads / 2)
        assertEquals("fifty, then ten", listOf(50, 10), told.map { it.size })
    }

    /*
     * The server failed for a photo as it was finished, and a newer look finds it gone from the phone, or edited. Fails if its
     * landing says that a photo is backed up which isn't on the phone, or an edit that isn't in HushOS.
     */
    @Test
    fun aLandingSaysNothingOfANewerPicture() {
        for (edited in listOf(false, true)) {
            val id = "1 $edited"
            gallery.take(id, "a photo, $edited", 1)
            // It lands, so that the server doesn't count as down.
            gallery.take("0 $edited", "an older one, $edited", 0)
            var fails = true
            var held: String? = null
            server.refusesInBatch = { id ->
                if (id in server.uploadsHeld && held == null) held = id
                if (fails && id == held) "unavailable" else null
            }
            var came = false
            val said = ArrayList<BackupStands?>()
            val ran = run(newer = {
                !came.also { came = true } && true.also {
                    fails = false
                    // The next one's batch finishes the first with it.
                    gallery.take("2 $edited", "another, $edited", 2)
                    if (edited) { gallery.take(id, "an edit", 1); gallery.photos[id] = gallery.photos.getValue(id).copy(second = "2"); gallery.broken += id } else gallery.photos -= id
                }
            }, told = { all -> said += all.filterKeys { it.id == id }.values })
            assertEquals(if (edited) BackupStands.WAITS else null, ran.photos[PhotoRef(id)])
            assertTrue(BackupStands.IN_HUSHOS !in said)
            assertEquals("it is there all the same", emptySet<String>(), server.uploadsHeld)
        }
    }

    /* The phone has too little free for a long video. Fails if that is tried all the same, if nobody can say so, if newer or older photos wait for it, or if it never goes. */
    @Test
    fun aPhotoThereIsNoRoomForHoldsUpNoOther() {
        gallery.take("1", "a photo", 1)
        gallery.take("2", ByteArray(3 shl 20) { 7 }, 2)
        gallery.take("3", "another", 3)
        phone.room = 102L shl 20
        val ran = run()
        assertEquals(BackupEnds.Through, ran.ends)
        assertEquals(listOf(setOf("2"), setOf("1", "3")), listOf(ran.standing(BackupStands.NO_ROOM), ran.standing(BackupStands.IN_HUSHOS)))
        // It grows while the run goes on, as another copy is taken away.
        gallery.take("4", "one more", 0)
        puts.clear()
        onStore = { method -> if (method == "PUT") phone.room = 104L shl 20; null }
        assertEquals(setOf("1", "2", "3", "4"), run().standing(BackupStands.IN_HUSHOS))
    }

    /*
     * A month later more photos are due than one question takes. Fails if the rest waits for other days while the phone charges, if
     * the run goes on with it on the battery, or if it asks for ever about those it can't decide.
     */
    @Test
    fun theMonthsQuestionGoesOnWhileThePhoneCharges() {
        for (n in 1..230) gallery.take("$n", "photo $n", n)
        assertEquals(230, run().standing(BackupStands.IN_HUSHOS).size)
        fun asks(): List<Int> { asked.clear(); assertEquals(BackupEnds.Through, run().ends); return asked.toList() }
        clock += 31L * 86_400_000
        assertEquals(listOf(200), asks())
        phone.charging = true
        assertEquals(listOf(30), asks())
        clock += 31L * 86_400_000
        // Nobody can say whose the new version is, so none is decided.
        copies = "replaced"
        assertEquals(listOf(200, 30), asks())
        copies = "there"
        clock += 31L * 86_400_000
        asked.clear()
        // Taken while the last of them are asked about.
        var came = false
        val ran = run(newer = { if (came || asked.size < 2) false else { gallery.take("new", "just taken", 300); came = true; true } })
        assertTrue("new" in ran.standing(BackupStands.IN_HUSHOS))
    }

    /* So many photos that were sent long ago, and are neither on the phone any more nor in HushOS. */
    private fun old(count: Int) {
        val list = PhotoList(app, vault.mirror, vault.api.session.userId)
        for (n in 1..count) list.change(PhotoTarget(place.space, place.folder, open = false), PhotoRef("old $n"), gallery.era) {
            ListedPhoto(PhotoSent("1", "old $n", false, false, null, emptyList()), Copy(java.util.UUID.randomUUID().toString(), java.util.UUID.randomUUID().toString()), n.toLong(), false)
        }
    }

    /* The last of the month's questions finds that HushOS lost a photo. Fails if the run says it is backed up all the same, and leaves it for another day. */
    @Test
    fun whatTheLastQuestionFindsLostGoesUpAgain() {
        gallery.take("1", "a photo", 1)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        old(200)
        copies = "missing"
        clock += 31L * 86_400_000
        phone.charging = true
        asked.clear()
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        assertEquals(listOf(200, 1), asked.take(2))
        assertEquals("sent again", 2, puts.size)
    }

    /* A photo is taken while the month's question goes on, and the phone says so once. Fails if it isn't sent. */
    @Test
    fun aPhotoTakenDuringTheLastQuestionGoesToo() {
        gallery.take("1", "a photo", 1)
        assertEquals(setOf("1"), run().standing(BackupStands.IN_HUSHOS))
        old(401)
        phone.charging = true
        asked.clear()
        var came = false
        val ran = run(newer = { if (came || asked.size < 2) false else { gallery.take("new", "just taken", 300); came = true; true } })
        assertEquals(listOf(200, 200), asked.take(2))
        assertEquals(setOf("1", "new"), ran.standing(BackupStands.IN_HUSHOS))
    }
}
