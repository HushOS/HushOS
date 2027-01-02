package com.hushos.app.data.transfers

import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.UploadWorker
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.freshMirror
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.trust.Trust
import com.hushos.app.data.vault.CopiedInPart
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.PasteBegun
import com.hushos.app.data.vault.addedMeanwhile
import com.hushos.app.data.vault.folderStayed
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.core.Integrity
import com.hushos.core.randomBytes
import kotlinx.coroutines.runBlocking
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
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/*
 * The server makes room in a drive that is full of earlier versions, and says when to ask again (MakingRoom): a queued upload, a
 * save another app made and a copy wait for it, for as long as it takes, and go once; whatever may not go any more by then doesn't.
 * Through the real Vault, DriveApi and queue against FakeDrive.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MakingRoomTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val trips = server.folder(server.root, "Trips")
    private val plan = server.file(trips, "Plan.txt", "the plan".toByteArray())
    private lateinit var vault: Vault
    private var clock = 1_000_000L

    @Before
    fun signIn() {
        Resumable.pause = {}
        freshMirror()
        FamilyFixture.signIn(server, "making-room-test")
        vault = Vault(app, DriveApi(Shared.session(app)!!))
        vault.listChildren(server.root)
        vault.listChildren(trips)
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(Executors.newSingleThreadExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        TransferQueue.onScreen = false
        Reservations.forgetHeld()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private val begins get() = server.requests.count { it == "POST /api/drive/uploads" }
    private val copies get() = server.requests.count { it.startsWith("POST /api/drive/nodes/") && it.endsWith("/copy") }
    private fun names(folder: String) = server.children(folder).map { server.record(it.id).name }.sorted()

    private fun room(seconds: Any? = 60) = 503 to JSONObject().put("code", "unavailable").put("message", "HushOS is making room in this drive.")
        .put("data", JSONObject().apply { if (seconds != null) put("retryInSeconds", seconds) })

    /* What the server says to what would put bytes in the drive, in order; nothing said, it takes it. Returns what each ask sent. */
    private fun answers(vararg said: Pair<Int, JSONObject>?): List<JSONObject> {
        val asked = ArrayList<JSONObject>()
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val lets = method == "POST" && (segments == listOf("drive", "uploads") || segments.size == 4 && segments[1] == "nodes" && segments[3] == "copy")
            if (!lets) before?.invoke(method, segments, query, body) else { asked.add(body); said.getOrNull(asked.size - 1) ?: before?.invoke(method, segments, query, body) }
        }
        return asked
    }

    /* What the job keeps of itself on disk, read again at each run. */
    private fun record(job: String) = SaveRecord(File(app.cacheDir, "$job.save"))

    /* One run of a queued upload of Notes.txt into `folder`. */
    private fun run(job: String = "job", folder: String = trips, replacing: String? = null, family: TransferQueue.Family? = null, keeping: (() -> Unit) -> Boolean = { it(); true },
                    moot: () -> Boolean = { false }, pause: (Long) -> Unit = {}): Opened =
        TransferQueue.runUpload(app, vault, job, File(app.cacheDir, "Notes.txt").apply { writeText("packing list") }, if (replacing == null) "Notes.txt" else "Plan.txt", "text/plain", folder,
            replacing, family, record(job), pause = { clock += it; pause(it) }, waiting = {}, progress = {}, now = { clock }, keeping = keeping, moot = moot)

    /*
     * Ten times the server has no room yet. Fails if the upload gives up, if it is asked for more often than the server said, if it
     * asks with another size (the server makes room for that one), if its row stops saying that it waits between two runs, if a run
     * never ends and keeps the others from their turn, or if it lands twice.
     */
    @Test
    fun anUploadWaitsForRoomForAsLongAsItTakesAndLandsOnce() {
        val asked = answers(*Array(10) { room() })
        val from = clock
        var runs = 1
        while (true) {
            try { run(); break } catch (full: MakingRoom) {
                assertTrue("its row doesn't say that it waits", record("job").waitsForRoom)
                assertEquals(60_000L, full.waitMs)
                clock += 60_000L
                runs++
            }
        }
        assertEquals(11, asked.size)
        assertEquals(600_000L, clock - from)
        assertEquals("one run has the others wait for ten minutes", 2, runs)
        assertEquals(1, asked.map { it.getString("ciphertextSize") }.toSet().size)
        assertEquals(listOf("Notes.txt", "Plan.txt"), names(trips))
        assertFalse("it says that it waits, and it is there", record("job").waitsForRoom)
    }

    /*
     * The server names a time later than a run may wait for, and the next run begins before it, read from the disk as by a new process.
     * Fails if that one asks sooner than the server said, or holds to a time that only a clock since set back has left.
     */
    @Test
    fun aRunThatBeginsTooEarlyHoldsToTheTimeTheServerNamed() {
        val asked = answers(room(600))
        fun ends() = assertThrows(MakingRoom::class.java) { run(pause = { throw AssertionError("it waited") }) }
        ends()
        clock += 100_000
        assertEquals(500_000L, ends().waitMs)
        assertEquals("it asked too soon", 1, asked.size)
        clock += 400_000
        val rests = ArrayList<Long>()
        answers(room(600))
        assertThrows(MakingRoom::class.java) { run(pause = { rests.add(it) }) }
        assertEquals(listOf(100_000L) to 2, rests to begins)
        clock -= 24 * 3_600_000L
        run(pause = { throw AssertionError("it waited for a time of the day after") })
        assertEquals(listOf("Notes.txt", "Plan.txt"), names(trips))
    }

    /* Nothing is asked for any more where the job was cancelled, its account signed out, the app locked, or the folder put in the Trash while it waited. */
    @Test
    fun nothingIsSentThatMayNotGoAnyMoreAfterTheWait() {
        answers(*Array(40) { room() })
        var here = true
        val ends = listOf<Pair<String, () -> Unit>>(
            "cancelled" to { assertThrows(JobStopped::class.java) { run("a", pause = { throw JobStopped() }) } },
            "signed out" to { assertThrows(JobStopped::class.java) { run("b", keeping = { write -> if (here) write(); here }, pause = { here = false }) } },
            "a newer save" to { var newer = false; assertThrows(MakingRoom::class.java) { run("c", moot = { newer }, pause = { newer = true }) } },
            "in the trash" to { assertFalse(assertThrows(Exception::class.java) { run("d", pause = { server.trash(trips) }) } is MakingRoom); server.putBack(trips) },
            "locked" to { assertThrows(SessionEnded::class.java) { run("e", pause = { vault.close() }) } },
        )
        for ((why, end) in ends) {
            val before = begins
            end()
            assertEquals(why, 1, begins - before)
        }
        assertEquals(listOf("Plan.txt"), names(trips))
    }

    /* The folder, and the file, got new keys while the upload waited. Fails if it goes under the old ones, or is refused for them. */
    @Test
    fun whatWaitedGoesUnderTheKeysOfByThen() {
        fun changed(ms: Long) { server.startRun(trips, maxOf(server.node(trips).keyEpoch, server.node(plan).keyEpoch) + 1); server.finishedElsewhere(trips); assertEquals(60_000L, ms) }
        answers(room())
        val made = run(pause = ::changed)
        assertEquals(server.node(trips).keyEpoch, server.node(made.id).parentKeyEpoch)
        assertEquals("Notes.txt", server.record(made.id).name)
        val first = server.node(plan).version!!.id
        answers(room())
        run("again", replacing = plan, pause = ::changed)
        assertFalse("no new version", server.node(plan).version!!.id == first)
    }

    /* The answer that there is room is lost on its way, then there is none, then there is. Fails if the file is there twice, or not at all. */
    @Test
    fun aLostAnswerBeforeTheWaitMakesNoSecondFile() {
        answers(null, room())
        server.dropReply = { method, path -> (method == "POST" && path == "drive/uploads").also { if (it) server.dropReply = null } }
        assertThrows(Unreachable::class.java) { run() }
        run()
        assertEquals(listOf("Notes.txt", "Plan.txt"), names(trips))
        assertEquals(3, begins)
    }

    /* It waited, and then the server is in trouble. Fails if its row goes on to say that room is made. */
    @Test
    fun aWaitThatEndsInTroubleIsNoWaitForRoomAnyMore() {
        answers(room(), 500 to JSONObject())
        assertEquals(500, assertThrows(ApiError::class.java) { run() }.status)
        assertFalse(record("job").waitsForRoom)
    }

    /* A drive that is full for good, a server in trouble and one that asks for patience in general are what they were: said, or tried again by the job. */
    @Test
    fun anythingElseIsNoWaitForRoom() {
        val others = listOf(402 to JSONObject().put("code", "quota").put("message", "Storage is full."), room(seconds = null), room(seconds = "60"), 500 to room().second, 429 to room().second,
            503 to JSONObject().put("data", JSONObject().put("retryInSeconds", 60)))
        for ((at, said) in others.withIndex()) {
            val asked = answers(said)
            val error = assertThrows(ApiError::class.java) { run("job-$at", pause = { throw AssertionError("it waited") }) }
            assertFalse("$said", error is MakingRoom)
            assertEquals(said.first, error.status)
            assertEquals(1, asked.size)
            assertFalse(record("job-$at").waitsForRoom)
            assertEquals(said.first, assertThrows(ApiError::class.java) { answers(said); vault.copy(plan, server.root, room = RoomWait(rest = { throw AssertionError("it waited") })) }.status)
        }
        assertEquals(listOf("Plan.txt"), names(trips))
    }

    /* A wait for a key change has its half hour from its own start: one that came after two hours without room isn't given up at once. */
    @Test
    fun aKeyChangeAfterALongWaitHasItsOwnHalfHour() {
        val rotating = 409 to JSONObject().put("code", "rotating").put("message", "Keys are changing.")
        answers(rotating, room(), rotating)
        var pauses = 0
        run(pause = { if (++pauses == 2) clock += 2 * 3_600_000L })
        assertEquals(listOf("Notes.txt", "Plan.txt"), names(trips))
    }

    /* Records of an app from before this one don't say whether they wait for room, and are read all the same. */
    @Test
    fun aRecordOfAnEarlierVersionIsStillRead() {
        val file = File(app.cacheDir, "earlier.save").apply { writeText("""{"replaces":"v1","keyChangeSince":5}""") }
        val read = SaveRecord(file)
        assertEquals(Triple("v1", 5L, false), Triple(read.replaces, read.keyChangeSince, read.waitsForRoom))
        read.waitsForRoom(until = 9L)
        assertEquals(Triple("v1", null, true), SaveRecord(file).let { Triple(it.replaces, it.keyChangeSince, it.waitsForRoom) })
    }

    private fun queued(): UUID = TransferQueue.upload(app, File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }, "Notes.txt", "text/plain", trips, null)
    private fun info(job: UUID): WorkInfo = WorkManager.getInstance(app).getWorkInfoById(job).get()!!

    /* Lets `job` run once on the test WorkManager, and how long it rests then. */
    private fun rests(job: UUID): Long {
        val runs = info(job).runAttemptCount
        val from = System.currentTimeMillis()
        WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(job)
        while (info(job).let { it.runAttemptCount == runs || it.state != WorkInfo.State.ENQUEUED }) {
            if (System.currentTimeMillis() > from + 15_000) throw AssertionError("the job is ${info(job)}")
            Thread.sleep(20)
        }
        Thread.sleep(200)
        return info(job).nextScheduleTimeMillis - from
    }

    /* As after `n` runs of `job`. Asked for by name: the library's database isn't among what the tests are compiled with. */
    private fun ran(job: UUID, n: Int) {
        fun Any.call(name: String, vararg with: String): Any? =
            javaClass.methods.first { it.name == name && it.parameterCount == with.size }.apply { isAccessible = true }.invoke(this, *with)
        val jobs = WorkManager.getInstance(app).call("getWorkDatabase")!!.call("workSpecDao")!!
        repeat(n) { jobs.call("incrementWorkSpecRunAttemptCount", job.toString()) }
        assertEquals(n, info(job).runAttemptCount)
    }

    /*
     * A job that waits for room rests between two runs, longer each time while the app is closed, and never for hours. On screen it
     * rests as long as the server said, after thirty runs too. Fails if the pause grows with the runs there, if an app that is opened
     * doesn't bring the next run near, or if the job that goes on isn't the same one.
     */
    @Test
    fun anOpenedAppGoesOnAtOnceAndAnOpenOneNeverRestsLonger() {
        // Longer than a run waits, so each run ends at its first answer.
        answers(*Array(3) { room(600) })
        val closed = queued()
        ran(closed, 30)
        assertTrue(rests(closed) in 3_590_000..3_615_000)
        assertTrue(TransferQueue.waitsForRoom(app, info(closed)))
        val tags = info(closed).tags
        TransferQueue.askForRoom(app)
        assertTrue("the opened app leaves it at its rest", info(closed).nextScheduleTimeMillis - System.currentTimeMillis() <= 1_000)
        assertEquals(WorkInfo.State.ENQUEUED to tags, info(closed).let { it.state to it.tags })
        assertEquals("one note of its waits", 1, tags.count { it.startsWith("waited:") })
        TransferQueue.onScreen = true
        for (runs in listOf(0, 30)) {
            val open = queued()
            ran(open, runs)
            val rest = rests(open)
            assertTrue("after $runs runs: $rest", rest in 590_000..615_000)
        }
    }

    /*
     * What waited for room thirty times, brought near as the app was opened, finds the server in trouble, twice. Fails if it then asks
     * without a pause, or if the pause counts the waits as tries and is hours long.
     */
    @Test
    fun whatWaitedForRoomHasTheOrdinaryPauseAfterAnotherFailure() {
        answers(room(600), 500 to JSONObject(), 500 to JSONObject())
        val job = queued()
        ran(job, 30)
        rests(job)
        SaveRecord.beside(File(info(job).tags.first { it.startsWith("file:") }.removePrefix("file:"))).waitsForRoom(until = 0)
        TransferQueue.askForRoom(app)
        val rest = rests(job)
        assertFalse(TransferQueue.waitsForRoom(app, info(job)))
        assertTrue("$rest", rest in 29_000..45_000)
        val next = rests(job)
        assertTrue("$next", next in 59_000..75_000)
    }

    /* Cancelled in the last second of a pause. Fails if it is sent all the same. */
    @Test
    fun anUploadStoppedAsItsPauseEndsIsNotSent() {
        val job = UUID.randomUUID()
        val staged = File(app.filesDir, "queue/$job/content").apply { parentFile!!.mkdirs(); writeText("packing list") }
        val request = TransferQueue.uploadRequest(job, staged, "text/plain", trips, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(job.toString(), "Notes.txt")
        val worker = TestListenableWorkerBuilder<UploadWorker>(app).setId(job).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
        val asked = answers(room(1))
        val stops = Thread { while (asked.isEmpty()) Thread.sleep(5); Thread.sleep(500); worker.stop(WorkInfo.STOP_REASON_CANCELLED_BY_APP) }.apply { start() }
        runBlocking { worker.doWork() }
        stops.join()
        assertEquals(1, asked.size)
        assertEquals(listOf("Plan.txt"), names(trips))
    }

    /* A save from another app waits for room as a newer one of the same file is made. Fails if the older one is waited for and sent first. */
    @Test
    fun aNewerSaveIsSentInPlaceOfTheOneThatWaits() {
        val target = WriteBacks.Target(server.workspace, plan, "Plan.txt", "text/plain", trips)
        fun saved(text: String) = WriteBacks.save(app, Reservations.generation, target, File(app.cacheDir, "save-${System.nanoTime()}").apply { writeText(text) })!!
        val slot = saved("first save").slot
        val before = server.extraRoutes
        val first = server.node(plan).versions.size
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads")) { server.extraRoutes = before; saved("second save"); room(1) } else null
        }
        val session = TransferQueue.accountTag(Shared.session(app)!!)
        val id = UUID.randomUUID()
        val request = TransferQueue.slotRequest(id, slot, WriteBacks.contentOf(app, slot), session = session)
        val worker = TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
        assertEquals(ListenableWorker.Result.success(), runBlocking { worker.doWork() })
        assertEquals("the older save was sent too", first + 1, server.node(plan).versions.size)
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        Vault(app, DriveApi(Shared.session(app)!!)).apply { listChildren(server.root); listChildren(trips) }.download(plan, out)
        assertEquals("second save", out.readText())
        assertNull(WriteBacks.pending(app, slot))
    }

    /*
     * A folder of three files is copied, and the second has to wait, twice. Fails if a file is copied twice or left out, if the wait
     * isn't said and its end neither, or if a change made here meanwhile waits for it.
     */
    @Test
    fun aCopiedFolderWaitsAtOneFileAndGoesOnThere() {
        for (name in listOf("A.txt", "B.txt")) server.file(trips, name, name.toByteArray())
        vault.list(trips, fresh = true)
        answers(null, room(), room(), null)
        val said = ArrayList<Boolean>()
        var rests = 0
        val copy = vault.copy(trips, server.root, "Trips copy", room = RoomWait(rest = { ms ->
            assertEquals(60_000L, ms)
            assertEquals(1, names(server.children(server.root).single { it.id != trips && it.kind == "folder" }.id).size)
            if (++rests == 1) assertTrue(Executors.newSingleThreadExecutor().submit { vault.rename(plan, "Plans.txt") }.runCatching { get(10, TimeUnit.SECONDS) }.isSuccess)
        }, making = { said.add(it) }))
        assertEquals(listOf(true, false), said)
        assertEquals(2, rests)
        assertEquals(5, copies)
        assertEquals(names(trips).size, names(copy.id).size)
        assertEquals(setOf("A.txt", "B.txt"), names(copy.id).toSet() - setOf("Plan.txt", "Plans.txt"))
    }

    /*
     * While a folder's copy waits at a file, a file still to come is deleted on another device, and the folder it goes into and the
     * one it is from get new keys. Fails if the rest is sealed under the old ones, if what still opens is left out, or if what went
     * isn't said.
     */
    @Test
    fun whatIsStillToBeCopiedIsLookedUpAgainAfterTheWait() {
        val files = listOf(plan) + listOf("A.txt", "B.txt", "C.txt").map { server.file(trips, it, it.toByteArray()) }
        val into = server.folder(server.root, "Into")
        vault.list(server.root, fresh = true); vault.list(into, fresh = true); vault.list(trips, fresh = true)
        var gone: String? = null
        val asked = answers(room())
        val inPart = assertThrows(CopiedInPart::class.java) {
            vault.copy(trips, into, room = RoomWait(rest = {
                for (folder in listOf(trips, into)) {
                    server.startRun(folder, server.node(folder).keyEpoch + 1 + asked.size)
                    server.finishedElsewhere(folder)
                }
                gone = files.last { it != waitingWith(asked) }
                server.trash(gone!!)
            }))
        }
        assertTrue(inPart.message!!, inPart.message!!.startsWith("One item"))
        val made = server.children(into).single()
        assertEquals(names(trips).toSet() - server.record(gone!!).name, names(made.id).toSet())
        for (file in server.children(made.id)) assertEquals(server.node(made.id).keyEpoch, file.parentKeyEpoch)
    }

    /*
     * The very file a folder's copy waits with goes to the Trash meanwhile, or into another folder. Fails if it is copied from there, if
     * the copy ends with it, or if nothing says that it was left out.
     */
    @Test
    fun theFileThatWaitsIsLeftOutOnceItIsNoLongerInItsFolder() {
        val other = server.folder(server.root, "Other")
        for (goes in listOf<(String) -> Unit>({ server.trash(it) }, { server.moveAs(it, other) })) {
            val from = server.folder(server.root, "From")
            val files = listOf("A.txt", "B.txt", "C.txt").associateBy { server.file(from, it, it.toByteArray()) }
            vault.list(server.root, fresh = true); vault.list(from, fresh = true)
            val asked = answers(null, room())
            lateinit var gone: String
            val name = "Copy of $from"
            val inPart = assertThrows(CopiedInPart::class.java) {
                vault.copy(from, server.root, name, room = RoomWait(rest = {
                    val version = asked.last().getString("sourceVersionId")
                    gone = files.keys.single { server.node(it).version!!.id == version }
                    goes(gone)
                }))
            }
            assertTrue(inPart.message!!, inPart.message!!.startsWith("One item"))
            val made = server.children(server.root).single { server.record(it.id).name == name }
            assertEquals(files.values.toSet() - files.getValue(gone), names(made.id).toSet())
            assertEquals(3, asked.size)
        }
    }

    /* A new version of the file is saved while its copy waits. Fails if that one is copied: it isn't what was asked for, nor the size room was made for. */
    @Test
    fun aFileSavedAgainWhileItsCopyWaitsIsNotCopied() {
        answers(room())
        val end = assertThrows(ApiError::class.java) { vault.copy(plan, server.root, room = RoomWait(rest = { server.newVersion(plan, "another plan".toByteArray()) })) }
        assertEquals("stale", end.code)
        assertEquals(1, copies)
    }

    private fun waitingWith(asked: List<JSONObject>): String = asked.last().getString("sourceVersionId").let { version ->
        server.children(trips).single { it.version?.id == version }.id
    }

    /* Nothing is copied any more once it was cancelled, the app was locked or the folder it goes into went to the Trash during the wait. */
    @Test
    fun nothingIsCopiedThatMayNotGoAnyMoreAfterTheWait() {
        val into = server.folder(server.root, "Into")
        vault.list(server.root, fresh = true); vault.list(into, fresh = true)
        answers(*Array(10) { room() })
        fun ends(why: String, what: (RoomWait) -> Unit): Throwable {
            lateinit var wait: RoomWait
            wait = RoomWait(rest = { what(wait) })
            val before = copies
            return assertThrows(why, Exception::class.java) { vault.copy(plan, into, room = wait) }.also { assertEquals(why, 1, copies - before) }
        }
        assertTrue(ends("cancelled") { it.end() } is RoomWaitEnded)
        assertEquals("trashed", (ends("in the trash") { server.trash(into) } as ApiError).code)
        server.putBack(into)
        assertTrue(ends("locked") { vault.close() } is SessionEnded)
        assertEquals(emptyList<String>(), names(into))
    }

    /* Cancelled as the file that waited goes in. Fails if the next one of its folder is still sent. */
    @Test
    fun aCancelledCopySendsNoFileAfterTheOneUnderWay() {
        server.file(trips, "A.txt", "a".toByteArray())
        vault.list(trips, fresh = true)
        answers(room())
        lateinit var wait: RoomWait
        wait = RoomWait(rest = {}, making = { if (!it) wait.end() })
        assertThrows(RoomWaitEnded::class.java) { vault.copy(trips, server.root, "Trips copy", room = wait) }
        assertEquals(2, copies)
    }

    /* Cancelled while a copy is made ready, as the server is asked for what that takes. Fails if the file, or the new folder, is sent all the same. */
    @Test
    fun aCopyCancelledWhileItIsMadeReadyIsNotSent() {
        for (item in listOf(plan, trips)) {
            val wait = RoomWait(rest = {})
            val sent = ArrayList<String>()
            server.extraRoutes = { method, segments, _, _ ->
                if (method == "GET") wait.end() else if (method == "POST" && (segments.last() == "copy" || segments == listOf("drive", "folders"))) sent.add(segments.last())
                null
            }
            assertThrows(RoomWaitEnded::class.java) { vault.copy(item, server.root, "Copy", room = wait) }
            assertEquals(emptyList<String>(), sent)
        }
        assertEquals(1, server.children(server.root).size)
    }

    /*
     * Whom this phone trusts is asked again after the wait, since it may have changed by then. Fails if the copy is signed by what it
     * knew before.
     */
    @Test
    fun aCopyIsSignedByWhomThisPhoneTrustsAfterTheWait() {
        val now = vault.trust()
        val before = Trust.of(UUID.randomUUID().toString(), randomBytes(32u), emptyList(), emptyList())
        fun signed(vararg said: Pair<Int, JSONObject>) = answers(*said).let {
            val made = vault.copy(plan, server.root, "Copy ${said.size}.txt", trust = before, room = RoomWait(rest = {}))
            vault.list(server.root, fresh = true)
            Prior.of(vault.inFull(vault.resolve(made.id)).node, now)
        }
        assertEquals(Prior(Integrity.RESEALED, Integrity.RESEALED), signed())
        assertEquals(Prior(Integrity.VERIFIED, Integrity.VERIFIED), signed(room()))
    }

    /* The phone has no connection as the wait ends. Fails if the copy is given up for that. */
    @Test
    fun aCopyWaitsOnWhileNothingAnswers() {
        answers(room())
        var rests = 0
        vault.copy(plan, server.root, room = RoomWait(rest = { server.dropReply = if (++rests < 3) { _, _ -> true } else null }))
        assertEquals(3, rests)
        assertEquals(2, copies)
    }

    private val mine = SaveSources.OwnWriting
    /* A tool's or an editor's save into `into`, which waits with `wait`. */
    private fun saving(wait: RoomWait?, into: String = trips, epoch: SaveRunJournal.Epoch = SaveRunJournal.Epoch(), pause: ((Int) -> Unit)? = {}): SaveRun {
        val writer = VaultSaveWriter(vault, epoch, wait) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        return SaveRun.start(writer, listOf(vault.resolve(into)), emptyList(), SaveRunJournal(File.createTempFile("save-runs", ".json").apply { delete() }, epoch), pause = pause, now = { clock })
    }

    /*
     * Eleven hours without room, for bytes held whole and for a file streamed as it is made. Fails if the save gives up, if it lands twice
     * or with other bytes, if the stream is read before it may go, or if whoever watches isn't told, once, that it waits and that it goes on.
     */
    @Test
    fun aSaveWaitsForRoomForAsLongAsItTakesAndLandsOnce() {
        val sends = listOf<Pair<String, (SaveRun) -> Opened>>("Held.txt" to { it.file("made".toByteArray(), "Held.txt", null, mine) },
            "Streamed.txt" to { run -> EntryStream(4).let { stream -> stream.write("made".toByteArray()); stream.finish(); run.file(stream, "Streamed.txt", null, mine) } })
        for ((name, send) in sends) {
            val asked = answers(*Array(11) { room() })
            val told = ArrayList<Pair<Boolean, Int>>()
            val rests = ArrayList<Long>()
            val landed = server.children(trips).size
            val run = saving(RoomWait(rest = { rests += it; clock += 3_600_000L }, making = { told += it to server.children(trips).size }))
            val made = send(run)
            run.finish()
            assertEquals(name, List(11) { 60_000L }, rests)
            assertEquals("it goes on as its bytes do", listOf(true to landed, false to landed), told)
            assertEquals("the server makes room for one size", 1, asked.map { it.getString("ciphertextSize") }.toSet().size)
            assertEquals("made", File(app.cacheDir, "read").also { vault.download(made.id, it) }.readText())
        }
        assertEquals(listOf("Held.txt", "Plan.txt", "Streamed.txt"), names(trips))
    }

    /*
     * Given up, its owner gone, signed out, or its folder in the Trash while it waited. Fails if the save asks again all the same, or if its
     * record stays for the next start.
     */
    @Test
    fun aSaveIsNotSentThatMayNotGoAnyMoreAfterTheWait() {
        answers(*Array(10) { room() })
        fun ends(why: String, what: (SaveRun, RoomWait, SaveRunJournal.Epoch) -> Unit): SaveRunStopped {
            val epoch = SaveRunJournal.Epoch()
            lateinit var wait: RoomWait
            lateinit var run: SaveRun
            val told = ArrayList<Boolean>()
            wait = RoomWait(rest = { what(run, wait, epoch) }, making = { told += it })
            run = saving(wait, epoch = epoch)
            val before = begins
            return assertThrows(why, SaveRunStopped::class.java) { run.file("made".toByteArray(), "Made.txt", null, mine) }
                .also { assertEquals(why, 1 to listOf(true, false), begins - before to told) }
        }
        assertEquals(SaveRunStopped.Reason.CANCELLED, ends("given up") { _, wait, _ -> wait.end() }.reason)
        assertEquals(SaveRunStopped.Reason.CANCELLED, ends("its owner gone") { run, _, _ -> run.holdTo { false } }.reason)
        assertEquals(SaveRunStopped.Reason.CANCELLED, ends("stopped") { run, _, _ -> run.cancel() }.reason)
        assertEquals(SaveRunStopped.Reason.SIGNED_OUT, ends("signed out") { _, _, epoch -> epoch.end() }.reason)
        assertEquals(SaveRunStopped.Reason.FAILED, ends("in the Trash") { _, _, _ -> server.trash(trips) }.reason)
        server.putBack(trips)
        assertEquals(listOf("Plan.txt"), names(trips))
    }

    /*
     * Given up once its wait was over: as its folder is looked up again, as the server gives it its room, and as a key change holds it up
     * then. Fails if the file is there after all, if its room stays taken, or if giving up takes as long as the key change's pause.
     */
    @Test
    fun aSaveGivenUpAfterTheWaitIsNotSentEither() {
        fun ends(why: String, sent: Int, vararg said: Pair<Int, JSONObject>, pause: ((Int) -> Unit)? = {}, at: (method: String, path: String, asked: Int, wait: RoomWait) -> Unit) {
            // The clean-up's look: nothing was made.
            server.extraRoutes = { method, segments, _, body ->
                if (method == "POST" && segments.lastOrNull() == "trash-batch") body.getJSONArray("nodeIds").let { ids ->
                    200 to JSONObject().put("results", org.json.JSONArray((0 until ids.length()).map { JSONObject().put("id", ids.getString(it)).put("status", "refused").put("reason", "not-found") }))
                } else null
            }
            val asked = answers(*said)
            var waited = false
            val wait = RoomWait(rest = { waited = true })
            server.beforeAnswer = { method, path -> if (waited) at(method, path, asked.size, wait) }
            val from = System.nanoTime()
            val end = assertThrows(why, SaveRunStopped::class.java) { saving(wait, pause = pause).file("made".toByteArray(), "Made.txt", null, mine) }
            server.beforeAnswer = null
            assertEquals(why, sent, asked.size)
            assertTrue("$why: it took ${(System.nanoTime() - from) / 1_000_000} ms", System.nanoTime() - from < 10_000_000_000L)
            assertTrue(why, end.cleanup != SaveCleanup.LEFT)
            assertTrue(why, server.requests.none { it.contains("/complete") })
        }
        ends("as its folder is looked up", 1, room()) { method, _, _, wait -> if (method == "GET") wait.end() }
        ends("as it gets its room", 2, room()) { method, path, _, wait -> if (method == "POST" && path.endsWith("/uploads")) wait.end() }
        assertTrue("its room stays taken", server.requests.any { it.contains("/abort") })
        val rotating = 409 to JSONObject().put("code", "rotating").put("message", "Keys are changing.")
        ends("as keys change", 2, room(), rotating, pause = null) { method, path, _, wait -> if (method == "POST" && path.endsWith("/uploads")) java.util.Timer(true).schedule(object : java.util.TimerTask() { override fun run() = wait.end() }, 500) }
        assertEquals(listOf("Plan.txt"), names(trips))
    }

    /*
     * Its family ended for this person while a tool's save waited, or was looked up again after that, and let them in again at once. Fails
     * if it waits on, as nobody gives it up, if it isn't told why, or if the file goes into the folder all the same.
     */
    @Test
    fun aSaveEndsWithItsFamily() {
        val family = inFamily()
        answers(room(60))
        fun ended() = com.hushos.app.data.families.FamilyEnds.post(Shared.session(app)!!.userId!!, listOf(family.workspaceId))
        val wait = RoomWait(making = { now -> if (now) java.util.Timer(true).schedule(object : java.util.TimerTask() { override fun run() = ended() }, 300) })
        val from = System.nanoTime()
        val end = assertThrows(SaveRunStopped::class.java) { saving(wait, into = family.rootId).file("made".toByteArray(), "Made.txt", null, mine) }
        assertTrue(System.nanoTime() - from < 20_000_000_000L)
        assertTrue(end.message, end.message!!.contains(FamilyWords.NOT_IN_FAMILY))
        assertEquals(1, begins)
        answers(room())
        server.beforeAnswer = { method, _ -> if (begins == 2 && method == "GET") ended() }
        val late = assertThrows(SaveRunStopped::class.java) { saving(RoomWait(rest = {}), into = family.rootId).file("made".toByteArray(), "Made.txt", null, mine) }
        server.beforeAnswer = null
        assertTrue(late.message, late.message!!.contains(FamilyWords.NOT_IN_FAMILY))
        assertEquals(2, begins)
    }

    /*
     * What the server says to the look after the wait. Fails if a busy one ends the save, if one that will never answer is asked for ever,
     * or if a session refused by then isn't said as one: the app would stay signed in to nothing.
     */
    @Test
    fun aBusyServerIsWaitedOnAndARefusalIsNot() {
        fun looked(status: Int, code: String): Pair<Int, Result<Opened>> {
            val asked = answers(room())
            val before = server.extraRoutes
            var rests = 0
            var once = true
            server.extraRoutes = { method, segments, query, body ->
                if (rests > 0 && once && method == "GET") { once = false; status to JSONObject().put("code", code).put("message", "No.") } else before?.invoke(method, segments, query, body)
            }
            val made = runCatching { saving(RoomWait(rest = { rests++ })).file("made".toByteArray(), "Made.txt", null, mine) }
            server.extraRoutes = before
            assertEquals(if (made.isSuccess) 2 else 1, asked.size)
            return rests to made
        }
        looked(429, "rate-limited").let { (rests, made) -> assertEquals(2 to true, rests to made.isSuccess) }
        looked(501, "not-implemented").let { (rests, made) -> assertEquals(1, rests); assertFalse((made.exceptionOrNull() as SaveRunStopped).sessionRefused) }
        looked(401, "unauthorized").let { (rests, made) -> assertEquals(1, rests); assertTrue((made.exceptionOrNull() as SaveRunStopped).sessionRefused) }
    }

    /* Two files of one run wait at once, as a tool's do. Fails if whoever watches hears of each, or that it goes on while one still waits. */
    @Test
    fun whoeverWatchesHearsOfTheFirstWaitAndTheLast() {
        answers(room(), room())
        val told = java.util.Collections.synchronizedList(ArrayList<Boolean>())
        val both = java.util.concurrent.CyclicBarrier(2)
        val turn = java.util.concurrent.Semaphore(1)
        val run = saving(RoomWait(rest = { both.await(20, TimeUnit.SECONDS); turn.acquire(); told.toList().let { assertEquals(listOf(true), it) } }, making = { told += it }))
        val sends = listOf("A.txt", "B.txt").map { name -> java.util.concurrent.FutureTask { run.file(name.toByteArray(), name, null, mine).also { turn.release() } }.also { Thread(it).apply { isDaemon = true }.start() } }
        sends.forEach { it.get(30, TimeUnit.SECONDS) }
        assertEquals(listOf(true, false), told)
        assertEquals(listOf("A.txt", "B.txt", "Plan.txt"), names(trips))
    }

    /* Nobody waits with it, as where an interrupted save is cleaned up. Fails if it waits at all. */
    @Test
    fun aSaveNobodyWaitsWithIsRefused() {
        answers(room())
        assertEquals("HushOS is making room in this drive.", assertThrows(SaveRunStopped::class.java) { saving(null).file("made".toByteArray(), "Made.txt", null, mine) }.message!!.substringBefore(" Nothing"))
        assertEquals(1, begins)
    }

    /* Someone else saved the file while the save waited. Fails if the save goes over theirs. */
    @Test
    fun aSaveOverAFileSavedMeanwhileIsStale() {
        answers(room())
        val file = vault.resolve(plan)
        var theirs: String? = null
        val run = saving(RoomWait(rest = { server.newVersion(plan, "theirs".toByteArray()); theirs = server.node(plan).version!!.id }))
        val saved = run.version("mine".toByteArray(), file, vault.resolve(trips), file.node.currentVersion!!.id, mine)
        assertEquals(VersionSaved.Stale(theirs), saved)
        assertEquals(theirs, server.node(plan).version!!.id)
    }

    /* The folder got new keys while a save waited, and the phone had no connection for a while after. Fails if it is given up, or goes under the old keys. */
    @Test
    fun aSaveGoesUnderTheKeysOfByThenOnceItIsAnswered() {
        answers(room())
        var rests = 0
        val made = saving(RoomWait(rest = {
            if (++rests == 1) { server.startRun(trips, maxOf(server.node(trips).keyEpoch, server.node(plan).keyEpoch) + 1); server.finishedElsewhere(trips) }
            server.dropReply = if (rests < 3) { _, _ -> true } else null
        })).file("made".toByteArray(), "Made.txt", null, mine)
        assertEquals(3 to 2, rests to begins)
        assertEquals(server.node(trips).keyEpoch, server.node(made.id).parentKeyEpoch)
    }

    /* A key change met after two hours without room has the half hour a key change has. Fails if the save is given up at once. */
    @Test
    fun aSavesKeyChangeAfterALongWaitHasItsOwnHalfHour() {
        val rotating = 409 to JSONObject().put("code", "rotating").put("message", "Keys are changing.")
        answers(rotating, room(), rotating)
        saving(RoomWait(rest = { clock += 2 * 3_600_000L })).file("made".toByteArray(), "Made.txt", null, mine)
        assertEquals(listOf("Made.txt", "Plan.txt"), names(trips))
    }

    private fun inFamily(): FamilyFixture {
        val family = FamilyFixture(server).apply { storePin(pin(listOf(r1, r2))) }
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        vault = phone.vault
        vault.listChildren(family.rootId, family.workspaceId)
        return family
    }

    /* The family's folder was let go of here during the wait and is open again after it. Fails if the copy goes by what it decided before. */
    @Test
    fun aCopyInAFamilyDecidesAgainAfterTheWait() {
        val family = inFamily()
        answers(room())
        val made = vault.copy(family.fileId, family.rootId, "Copy.txt", room = RoomWait(rest = { vault.forgetWorkspaces(listOf(family.workspaceId)) }))
        assertEquals(family.rootId, server.node(made.id).parentId)
        assertEquals(2, copies)
    }

    /* This person was taken out of the family while an upload, or a copy, waited. Fails if either is sent once more. */
    @Test
    fun nothingGoesIntoAFamilyThisPersonIsNoLongerIn() {
        val family = inFamily()
        answers(*Array(4) { room() })
        assertThrows(FamilyFailure::class.java) { vault.copy(family.fileId, family.rootId, "Copy.txt", room = RoomWait(rest = { family.notMember = true })) }
        assertEquals(1, copies)
        family.notMember = false
        vault = inFamilyAgain(family)
        val end = assertThrows(FamilyFailure::class.java) { run(folder = family.rootId, family = TransferQueue.Family(family.groupId, family.workspaceId), pause = { family.notMember = true }) }
        assertEquals(FamilyWords.NOT_IN_FAMILY, end.message)
        assertEquals(1, begins)
    }

    private fun inFamilyAgain(family: FamilyFixture): Vault = family.phone().also { assertTrue(it.sync.sync(family.summary) is FamilyState.Accepted) }.vault

    /*
     * In a family's folder every new file takes a key number. Fails if a refused upload, a copy or a save asks for another one at each look,
     * or if what it lands with isn't the one it asked for.
     */
    @Test
    fun aFamilysFileAsksForOneNumberHoweverLongItWaits() {
        val family = inFamily()
        val numbers = { server.requests.count { it == "POST /api/drive/workspaces/${family.workspaceId}/epochs" } }
        val of = TransferQueue.Family(family.groupId, family.workspaceId)
        val bytes = "made".toByteArray()
        for (send in listOf({ run(folder = family.rootId, family = of) }, { vault.copy(family.fileId, family.rootId, "Copy.txt", room = RoomWait(rest = {})) },
            { saving(RoomWait(rest = {}), into = family.rootId).file(bytes, "Made.txt", null, mine) })) {
            val asked = answers(*Array(4) { room() })
            val before = numbers()
            val made = send()
            assertEquals(5, asked.size)
            assertEquals(1, numbers() - before)
            assertEquals(1, asked.map { it.getJSONObject("node").getLong("keyEpoch") }.toSet().size)
            assertEquals(asked.last().getJSONObject("node").getLong("keyEpoch"), server.node(made.id).keyEpoch)
            assertEquals("each ask is for a file of its own", 5, asked.map { it.getJSONObject("node").getString("id") }.toSet().size)
        }
    }

    /* A number drawn before the folder got a new key, or before its family was let go of here, is older than that key. Fails if it is used after. */
    @Test
    fun aNumberFromBeforeAKeyChangeIsNeverUsedAfterIt() {
        val folder = vault.resolve(trips)
        val kept = UnusedNumbers()
        fun number() = UnusedNumbers.Number(folder, 2L, 7uL)
        assertEquals(7uL, number().ifFor(vault.resolve(trips), 2L))
        assertNull(number().ifFor(folder.copy(node = folder.node.copy(keyEpoch = folder.node.keyEpoch + 1uL)), 2L))
        assertNull(number().ifFor(vault.resolve(server.root), 2L))
        assertNull(number().ifFor(folder, 3L))
        kept.keep("a", number())
        kept.take("a")
        assertNull("used, or asked for in vain, it is gone", kept.take("a"))
        kept.keep("a", number())
        kept.clear()
        assertNull(kept.take("a"))
    }

    private fun full() = 402 to JSONObject().put("code", "quota-exceeded").put("message", "Not enough storage. Free some up or upgrade your plan.")

    /* A folder of four files, two of them in a folder of its own, in `parent`. */
    private fun tree(parent: String, name: String): String = server.folder(parent, name).also { top ->
        val sub = server.folder(top, "Sub")
        for ((at, file) in listOf(top to "A.txt", top to "B.txt", sub to "C.txt", sub to "D.txt")) server.file(at, file, file.toByteArray())
    }

    /* The one folder called `name` in `parent` has all of it, each once. */
    private fun whole(parent: String, name: String) {
        val made = server.children(parent).single { it.trashedAt == null && server.record(it.id).name == name }.id
        assertEquals(name, listOf("A.txt", "B.txt", "Sub"), names(made))
        assertEquals(name, listOf("C.txt", "D.txt"), names(server.child(made, "Sub").id))
    }

    /*
     * The drive is full in the middle of a pasted folder: of a copy in it, of one out of a share, and of a move into a family's folder.
     * Each goes on once there is room, a second time in the middle of the folder inside. Fails if a second folder is made, or if a file
     * is sent twice or left out.
     */
    @Test
    fun aFolderThatDidntFitGoesOnWhereItStopped() {
        server.pinGrace()
        val (own, moves) = listOf("Own", "Moves").map { tree(server.root, it) }
        val theirs = tree(server.graceRoot, "Theirs")
        server.shareWithMe(theirs)
        val family = inFamily()
        vault.listChildren(server.root)
        vault.mountShares()
        val ways = listOf<Triple<String, String, (PasteBegun) -> Unit>>(
            Triple("Copied", server.root) { vault.copy(own, server.root, "Copied", room = RoomWait(), begun = it) },
            Triple("Across", server.root) { vault.copyAcross(theirs, server.root, "Across", begun = it) },
            Triple("Moves", family.rootId) { vault.moveAcross(moves, family.rootId, begun = it) },
        )
        for ((name, parent, go) in ways) {
            // A move tries the rest of a folder too: there three files are left over at once.
            val move = name == "Moves"
            val asked = if (move) answers(null, full(), full(), full()) else answers(null, full(), null, full(), null, full())
            val begun = PasteBegun()
            var refused = 0
            while (true) {
                try { go(begun); break } catch (error: ApiError) { assertEquals(name, 402, error.status); assertTrue(name, ++refused < 5) }
            }
            assertEquals(name, if (move) 1 else 3, refused)
            assertEquals("$name: each file lands once", 4 + 3, asked.size)
            whole(parent, name)
        }
        assertTrue("the emptied folder", server.node(moves).trashedAt != null)
    }

    /* The folder that was begun is trashed, or moved, before the rest goes. Fails if the rest lands there, or if the new one lacks what was in it. */
    @Test
    fun aFolderThatWasBegunAndIsGoneIsMadeAnew() {
        val own = tree(server.root, "Own")
        val other = server.folder(server.root, "Other")
        vault.list(server.root, fresh = true)
        for ((name, goes) in listOf<Pair<String, (String) -> Unit>>("Trashed" to { server.trash(it) }, "Moved" to { server.moveAs(it, other) })) {
            val begun = PasteBegun()
            answers(null, null, full())
            assertEquals(402, assertThrows(ApiError::class.java) { vault.copy(own, server.root, name, begun = begun) }.status)
            goes(server.child(server.root, name).id)
            vault.copy(own, server.root, name, begun = begun)
            whole(server.root, name)
        }
    }

    /* The folder that was begun is there and doesn't open just now. Fails if all of it is made a second time. */
    @Test
    fun aFolderThatWasBegunAndDoesntOpenIsNotMadeTwice() {
        val own = tree(server.root, "Own")
        vault.list(server.root, fresh = true)
        val begun = PasteBegun()
        answers(null, full())
        assertThrows(ApiError::class.java) { vault.copy(own, server.root, "Copied", begun = begun) }
        val (folders, asked) = server.children(server.root).size to copies
        server.damage(server.child(server.root, "Copied").id)
        assertThrows(ItemUnreadable::class.java) { vault.copy(own, server.root, "Copied", begun = begun) }
        assertEquals(folders to asked, server.children(server.root).size to copies)
    }

    /* The folder it goes into was moved into the very folder that is copied, on another device. Fails if the copy goes on into itself. */
    @Test
    fun aFolderIsNeverCopiedIntoItselfWhenItGoesOn() {
        val own = tree(server.root, "Own")
        val into = server.folder(server.root, "Into")
        vault.list(server.root, fresh = true); vault.list(into, fresh = true)
        val begun = PasteBegun()
        answers(null, full())
        assertThrows(ApiError::class.java) { vault.copy(own, into, "Copied", begun = begun) }
        val asked = copies
        server.moveAs(into, own)
        // As it was begun, and with what was begun in the Trash.
        for (gone in listOf(false, true)) {
            if (gone) server.trash(server.child(into, "Copied").id)
            assertEquals("Can’t paste a folder into itself.", assertThrows(Refused::class.java) { vault.copy(own, into, "Copied", begun = begun) }.message)
            assertEquals(asked, copies)
        }
    }

    /*
     * A file is saved again after it didn't fit, and one that was cut is only renamed. Fails if what is there now goes in place of what
     * was pasted, and above all if a move has the server delete it.
     */
    @Test
    fun whatChangedSinceItDidntFitDoesntGo() {
        server.pinGrace()
        val theirs = server.file(server.graceRoot, "Theirs.txt", "theirs".toByteArray())
        server.shareWithMe(theirs)
        val family = inFamily()
        vault.listChildren(server.root); vault.listChildren(trips)
        vault.mountShares()
        val save = { id: String -> server.newVersion(id, "saved since".toByteArray()); Unit }
        val ways = listOf<Triple<String, (PasteBegun) -> Unit, (String) -> Unit>>(
            Triple(plan, { vault.copy(plan, server.root, begun = it) }, save),
            Triple(theirs, { vault.copyAcross(theirs, server.root, begun = it) }, save),
            Triple(plan, { vault.moveAcross(plan, family.rootId, begun = it) }, save),
            Triple(plan, { vault.moveAcross(plan, family.rootId, begun = it) }, { server.renameAs(it, "Renamed.txt") }),
        )
        for ((at, way) in ways.withIndex()) {
            val (file, go, change) = way
            val begun = PasteBegun()
            val asked = answers(full())
            assertEquals("$at", 402, assertThrows(ApiError::class.java) { go(begun) }.status)
            change(file)
            vault.list(trips, fresh = true); vault.mountShares()
            val end = assertThrows("$at", Exception::class.java) { go(begun) }
            assertTrue("$at: $end", (end as? ApiError)?.code == "stale" || end.message!!.contains("changed while it was being moved"))
            assertEquals("$at: asked for no more", 1, asked.size)
            assertNull("$at", server.node(file).trashedAt)
        }
    }

    /*
     * Between two tries a file goes into another folder of the one that is pasted. Fails if one that was copied is left out where it is
     * now, or if a move takes one that was refused as if it had never been asked for.
     */
    @Test
    fun aFileMovedWithinWhatIsPastedGoesByWhereItIsNow() {
        val family = inFamily()
        for ((move, trashed) in listOf(false to false, false to true, true to false)) {
            val own = tree(server.root, "Own $move $trashed")
            vault.listChildren(server.root); vault.list(own, fresh = true)
            val sub = server.child(own, "Sub").id
            vault.list(sub, fresh = true)
            val begun = PasteBegun()
            val go = { if (move) vault.moveAcross(own, family.rootId, begun = begun) else vault.copy(own, server.root, "Copied $trashed", begun = begun) }
            // Of a copy one file lands. Of a move none does.
            val asked = if (move) answers(*Array(4) { full() }) else answers(null, full())
            assertEquals(402, assertThrows(ApiError::class.java) { go() }.status)
            val top = server.children(own).filter { it.kind == "file" }.map { it.id }
            val versions = asked.map { ask -> if (move) ask.getJSONObject("moveOf").getString("versionId") else ask.getString("sourceVersionId") }
            val first = (top + server.children(sub).map { it.id }).single { server.node(it).version!!.id == versions[0] }
            server.moveAs(first, if (first in top) sub else own)
            vault.list(own, fresh = true); vault.list(sub, fresh = true)
            if (move) {
                assertThrows(Refused::class.java) { go() }
                assertEquals("only the other three", 4 + 3, asked.size)
                assertNull(server.node(first).trashedAt)
            } else {
                // It was copied into the folder inside, which comes first: there still, or in the Trash.
                assertFalse(first in top)
                val made = server.child(server.root, "Copied $trashed").id
                if (trashed) server.trash(server.child(made, "Sub").id)
                go()
                fun inside(folder: String): Map<String, List<String>> = mapOf("" to server.children(folder).filter { it.kind == "file" && it.trashedAt == null && it.id != first }.map { server.record(it.id).name }.sorted()) +
                    server.children(folder).filter { it.kind == "folder" && it.trashedAt == null }.associate { server.record(it.id).name to names(it.id) }
                val (from, copied) = inside(own) to inside(made)
                for ((folder, files) in from) assertTrue("$folder: $files of ${copied[folder]}", copied[folder].orEmpty().containsAll(files))
                val name = server.record(first).name
                assertTrue("where it is now", name in copied.getValue(""))
            }
        }
    }

    /* A folder inside goes elsewhere and back again, each time between two tries. Fails if it, or its file, is made again where it was made first. */
    @Test
    fun whatIsMovedThereAndBackIsNotMadeTwice() {
        val own = server.folder(server.root, "Own")
        val sub = server.folder(own, "Sub")
        val inner = server.folder(sub, "Inner")
        server.file(inner, "First.txt", "first".toByteArray())
        server.file(own, "Last.txt", "last".toByteArray())
        val begun = PasteBegun()
        val asked = answers(null, full(), null, full())
        for (next in listOf(own, sub)) {
            vault.list(server.root, fresh = true)
            assertEquals(402, assertThrows(ApiError::class.java) { vault.copy(own, server.root, "Copied", begun = begun) }.status)
            server.moveAs(inner, next)
            for (folder in listOf(own, sub)) vault.list(folder, fresh = true)
        }
        vault.copy(own, server.root, "Copied", begun = begun)
        val made = server.child(server.root, "Copied").id
        assertEquals(listOf("Inner", "Last.txt", "Sub"), names(made))
        assertEquals(listOf("Inner"), names(server.child(made, "Sub").id))
        for (folder in listOf(made, server.child(made, "Sub").id)) assertEquals(listOf("First.txt"), names(server.child(folder, "Inner").id))
        assertEquals("First twice, for its two places, and Last three times", 5, asked.size)
    }

    /*
     * A folder that didn't fit into a family's gets a file, or a folder, from another device, beside what didn't fit or in a folder of it.
     * Fails if that moves too, and the family can open it, or if the rest can't go on for it while there is still no room.
     */
    @Test
    fun whatIsAddedToAFolderAfterItsMoveBeganStays() {
        val family = inFamily()
        for ((folder, within) in listOf(false to false, true to false, false to true)) {
            val at = "Own $folder $within"
            val own = tree(server.root, at)
            val into = if (within) server.child(own, "Sub").id else own
            vault.listChildren(server.root); vault.list(own, fresh = true)
            val begun = PasteBegun()
            answers(*Array(4) { full() })
            assertEquals(402, assertThrows(ApiError::class.java) { vault.moveAcross(own, family.rootId, begun = begun) }.status)
            val added = if (folder) server.folder(into, "Diary").also { server.file(it, "Page.txt", "page".toByteArray()) } else server.file(into, "Diary", "diary".toByteArray())
            if (within) server.file(into, "Notes", "notes".toByteArray())
            // One that doesn't open here takes nothing from the rest either.
            val shut = if (folder) server.file(into, "Shut", "shut".toByteArray()).also { server.damage(it) } else null
            vault.list(own, fresh = true)
            // The folder in it comes first: what didn't fit of that goes, what was added to it stays, and the rest still doesn't fit.
            if (within) answers(null, null, full(), full()) else answers(*Array(4) { full() })
            assertEquals("$at: still no room", 402, assertThrows(ApiError::class.java) { vault.moveAcross(own, family.rootId, begun = begun) }.status)
            assertEquals(if (within) folderStayed("Sub", 2) else if (folder) folderStayed(at, 2) else addedMeanwhile("Diary"), assertThrows(Refused::class.java) { vault.moveAcross(own, family.rootId, begun = begun) }.message)
            if (shut != null) { assertEquals(at, into to null, server.node(shut).let { it.parentId to it.trashedAt }); server.drop(shut) }
            assertEquals(at, into to null, server.node(added).let { it.parentId to it.trashedAt })
            assertNull(at, server.node(own).trashedAt)
            val made = server.child(family.rootId, at).id
            assertEquals("$at: the rest went", listOf("A.txt", "B.txt", "Sub") to listOf("C.txt", "D.txt"), names(made) to names(server.child(made, "Sub").id))
            assertEquals("$at: and nothing else stayed", if (within) listOf("Sub") to listOf("Diary", "Notes") else listOf("Diary", "Sub") to emptyList<String>(), names(own) to names(server.child(own, "Sub").id))
        }
    }

    /*
     * A key change drops the rows held here before the rest goes. Fails if a family's own folder, a file in it, or what somebody shared is then
     * asked for by its id alone, which finds none of them.
     */
    @Test
    fun whatIsPastedIsFoundAgainInItsOwnDrive() {
        server.pinGrace()
        val theirs = server.file(server.graceRoot, "Theirs.txt", "theirs".toByteArray())
        server.shareWithMe(theirs)
        val family = inFamily()
        vault.listChildren(server.root); vault.listChildren(trips)
        vault.mountShares()
        val root = vault.item(server.root)!!.node.workspaceId
        val ways = listOf<Triple<Opened, Pair<String, String>, () -> Unit>>(
            Triple(vault.item(family.workspaceId, family.fileId)!!, family.rootId to family.workspaceId) { vault.copy(family.fileId, family.rootId, "Again.txt") },
            Triple(vault.item(server.graceWorkspace, theirs)!!, server.root to root) { vault.copyAcross(theirs, server.root, "Again.txt") },
            Triple(vault.item(plan)!!, family.rootId to family.workspaceId) { vault.moveAcross(plan, family.rootId, root) },
        )
        for ((item, into, go) in ways) {
            vault.nodes.forgetRows()
            vault.findAgain(item, into.first, into.second)
            go()
        }
        assertEquals(1, names(family.rootId).count { it == "Again.txt" })
        assertEquals(1, names(server.root).count { it == "Again.txt" })
        assertTrue("Plan.txt" in names(family.rootId) && "Plan.txt" !in names(trips))
    }
}
