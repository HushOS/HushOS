package com.hushos.app.data.transfers

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.KeyChangeConflict
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Signer
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.VersionView
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.editor.TextEditing
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.freshMirror
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.trust.copyVersionSignature
import com.hushos.app.data.vault.AmendRefused
import com.hushos.app.data.vault.EditSessionSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.ResultLanded
import com.hushos.app.data.vault.SaveRekeyed
import com.hushos.app.data.vault.SaveStale
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.wholeMetadata
import com.hushos.core.Integrity
import com.hushos.core.MadeItem
import com.hushos.core.madeWith
import com.hushos.core.nothingMade
import com.hushos.core.NodeMetadata
import com.hushos.core.PlannedResult
import com.hushos.core.TrustedKeys
import com.hushos.core.VersionStatement
import com.hushos.core.deviceRemember
import com.hushos.core.randomBytes
import com.hushos.core.runEstimate
import com.hushos.core.signingPublicKey
import com.hushos.core.versionIntegrity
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
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/*
 * The save path on the phone (SaveRuns.kt). A run decides before anything is made whether it may write and whether it
 * fits, saves results from memory under the next free name, ends a version race `stale`, and leaves no new file behind when
 * it stops. Each test fails on the defect a person would see: a run that starts and fails halfway, a laundered mark, a
 * half-made result left behind, a file an editor may only trash deleted forever, a row the next open needs lost, a row
 * written after a sign-out.
 */
class SaveRunTest {
    private fun opened(id: String, parent: String? = "root", version: String? = null, keyEpoch: ULong = 1uL, name: String = id,
                       workspace: String = "ws"): Opened {
        val current = version?.let { VersionView(it, "o", "", "ready", 3u, 1, "n", null, null, null) }
        val node = NodeView(id, workspace, parent, if (version == null) "folder" else "file", keyEpoch, 1uL, "", 1uL, "", current, null, null, null)
        return Opened(node, NodeMetadata(name, null, null, null, emptyMap()))
    }

    /* A journal of its own session: another test's sign-out (AccountStoreTest wipes) never ends it. */
    private fun journal(epoch: SaveRunJournal.Epoch = SaveRunJournal.Epoch()) =
        SaveRunJournal(Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile(), epoch)
    private val own = SaveSources.OwnWriting

    /* The drive as a run's clean-up meets it: nodes live, in the Trash or deleted; uploads open or finished. */
    private class FakeWriter(var room: SaveRoom = SaveRoom.Own(1L shl 40)) : SaveRunWriter {
        override var account: String? = "me"
        var refusal: String? = null
        var names = listOf<String>()
        var member = true
        var offline = false
        var denied = false
        /* A family manager paused this person's changes: every write refused `held`. */
        var held = false
        val refuse = HashSet<String>()
        val busy = HashSet<String>()
        val live = HashSet<String>()
        val trashed = HashSet<String>()
        val purged = HashSet<String>()
        val open: MutableSet<String> = java.util.Collections.synchronizedSet(HashSet())
        val finished = HashSet<String>()
        val aborted = ArrayList<String>()
        val uploads = ArrayList<Triple<String, Opened?, Prior?>>()
        /* What each upload's record was given beside its name, in order. */
        val said = ArrayList<Map<String, String>>()
        val startedFrom = ArrayList<String?>()
        /* The editing session each upload of a result named, in order. */
        val sessions = ArrayList<EditSessionSave?>()
        var fresh: ((Opened) -> Opened?)? = null
        var listing: (() -> Unit)? = null
        val answers = ArrayDeque<(Int) -> Unit>()
        /* The destination's key epoch each upload and folder was sealed under, and each folder refresh. */
        val folderEpochs = ArrayList<ULong>()
        var refreshes = 0
        val folderAnswers = ArrayDeque<() -> Unit>()
        var making: (() -> Unit)? = null
        var landing: (() -> Unit)? = null
        /* Runs before the begin's ids reach the run (a begin still on its way). */
        var beginning: (() -> Unit)? = null
        /* What each folder refresh does, in order (default: the folder at the next key epoch). */
        val refreshAnswers = ArrayDeque<() -> Unit>()
        /* Uploads the server is still completing: an abort is answered UNKNOWN (VaultSaveWriter.abortUpload after its tries). */
        val completing = HashSet<String>()
        var roomHook: (() -> Unit)? = null
        /* A folder created whose answer never comes back. */
        var loseAnswer = false
        /* The answer is cut while the server is still making the folder: it lands in `later`, made once the test says. */
        var createLater = false
        val later = ArrayList<String>()
        /* A creation the server refuses with its reason. */
        var refuseCreation: ApiError? = null
        /* Items in a folder, for lookFolder; and a hook that runs before each look. */
        val items = HashMap<String, Int>()
        var looking: (() -> Unit)? = null
        /* Parts each upload sends, a few milliseconds apart; one for an upload already aborted is refused, as the store does. */
        var parts = 1
        @Volatile var stopStarted = false
        @Volatile var partsAfterStop = 0
        var namesFail = false
        var uploading: (() -> Unit)? = null
        /* Uploads whose parts went out after their begin was taken. */
        var partsSent = 0
        private var count = 0

        override fun refusal(target: Opened) = refusal
        override fun room(workspaceId: String): SaveRoom { roomHook?.invoke(); return room }
        override fun names(folder: Opened): List<String> {
            listing?.invoke()
            if (namesFail) throw Unreachable()
            return names
        }
        override fun makeFolder(folder: Opened, name: String, copy: Prior?, minted: (String) -> Unit): Opened {
            folderEpochs += folder.node.keyEpoch
            folderAnswers.removeFirstOrNull()?.invoke()
            // Its id heard before the creation is sent, as the vault's createFolder does.
            minted("made-$name")
            making?.invoke()
            refuseCreation?.let { throw it }
            if (createLater) { later += "made-$name"; throw Unreachable() }
            live += "made-$name"
            places["made-$name"] = folder.id
            if (loseAnswer) throw Unreachable()
            return Opened(NodeView("made-$name", "ws", folder.id, "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(name, null, null, null, emptyMap()))
        }
        override fun uploadResult(bytes: ByteArray, name: String, mime: String?, folder: Opened, replacing: Opened?, startedFrom: String?, copy: Prior?,
                                  attributes: Map<String, String>, thumbnail: ByteArray?, onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit,
                                  editSession: EditSessionSave?): Opened {
            val n = ++count
            uploads.add(Triple(name, replacing, copy))
            said += attributes
            folderEpochs += folder.node.keyEpoch
            this.startedFrom.add(startedFrom)
            sessions.add(editSession)
            val nodeId = replacing?.id ?: "node-$n"
            open += "up-$n"
            beginning?.invoke()
            try {
                onBegun(Vault.BegunIds(beginWorkspace, "up-$n", nodeId, "ver-$n"))
            } catch (error: Exception) {
                // As the vault does: nothing is sent, the reservation goes.
                open -= "up-$n"
                aborted += "up-$n"
                throw error
            }
            // Its parts on their way, the completion not yet sent.
            repeat(parts) {
                if ("up-$n" !in open) throw ApiError(404, "There is no such upload.")
                if (stopStarted) partsAfterStop++
                if (parts > 1) Thread.sleep(10)
            }
            partsSent++
            uploading?.invoke()
            answers.removeFirstOrNull()?.invoke(n)
            try {
                onCompleting("up-$n")
            } catch (error: Exception) {
                // As the vault does: a run that stopped refuses the completion, and the reservation goes.
                open -= "up-$n"
                aborted += "up-$n"
                throw error
            }
            landing?.invoke()
            open -= "up-$n"
            finished += "up-$n"
            if (replacing == null) { add(nodeId, folder.id); versions[nodeId] = "ver-$n" }
            return Opened(NodeView(nodeId, "ws", folder.id, "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(name, null, null, null, emptyMap()))
        }
        /* What each streamed upload read, in full, once it landed. */
        val streamed = ArrayList<ByteArray>()
        /* As the vault streams one: begun, read a chunk at a time, aborted if the stream fails, completed only once it all came. */
        override fun uploadStreamed(stream: EntryStream, name: String, mime: String?, folder: Opened, copy: Prior?, attributes: Map<String, String>,
                                    onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit): Opened {
            val n = ++count
            uploads.add(Triple(name, null, copy))
            said += attributes
            val nodeId = "node-$n"
            open += "up-$n"
            val bytes = java.io.ByteArrayOutputStream()
            try {
                onBegun(Vault.BegunIds(beginWorkspace, "up-$n", nodeId, "ver-$n"))
                var at = 0L
                while (at < stream.size) {
                    val piece = ByteArray(minOf(8L shl 20, stream.size - at).toInt())
                    stream.read(at, piece)
                    bytes.write(piece)
                    at += piece.size
                }
                onCompleting("up-$n")
            } catch (error: Exception) {
                open -= "up-$n"
                aborted += "up-$n"
                throw error
            }
            open -= "up-$n"
            finished += "up-$n"
            add(nodeId, folder.id)
            versions[nodeId] = "ver-$n"
            streamed += bytes.toByteArray()
            return Opened(NodeView(nodeId, "ws", folder.id, "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(name, null, null, null, emptyMap()))
        }
        /* There, but out of this person's reach (a share that ended): answered not found. */
        val unreachable = HashSet<String>()
        /* Folders found whose items can't be counted (in the Trash). */
        val uncounted = HashSet<String>()
        override fun lookFolder(id: String, workspaceId: String): FolderCount? {
            looking?.invoke()
            if (offline) throw Unreachable()
            if (id in unreachable) return null
            if (id in uncounted) return FolderCount.Uncounted
            return if (id in live || id in trashed) FolderCount.Items(items[id] ?: 0) else null
        }
        override fun fresh(file: Opened, folder: Opened): Opened? {
            val look = fresh ?: return file
            return look(file)
        }
        /* The workspace a begin is answered in; a re-listing that names another folder. */
        var beginWorkspace = "ws"
        var refreshedAs: Opened? = null
        override fun refreshFolder(folder: Opened): Opened {
            refreshes++
            refreshAnswers.removeFirstOrNull()?.invoke()
            refreshedAs?.let { return it }
            return Opened(folder.node.copy(keyEpoch = folder.node.keyEpoch + 1uL), folder.metadata)
        }
        /* Runs as each abort is asked (the vault's pause while an upload is still finishing). */
        var abortPause: (() -> Unit)? = null
        override fun abortUpload(uploadId: String, workspaceId: String): SaveAbortFate {
            abortPause?.invoke()
            if (offline) return SaveAbortFate.UNKNOWN
            if (held) return SaveAbortFate.HELD
            if (denied) return SaveAbortFate.DENIED
            if (uploadId in completing) return SaveAbortFate.UNKNOWN
            aborted += uploadId
            if (uploadId in finished) return SaveAbortFate.FINISHED
            return if (open.remove(uploadId)) SaveAbortFate.ABORTED else SaveAbortFate.GONE
        }
        /* Every request a clean-up sends, in order; and a hook that runs once a trash has been answered. */
        val sent = java.util.Collections.synchronizedList(ArrayList<String>())
        var afterTrash: (() -> Unit)? = null
        override fun trash(ids: List<String>, workspaceId: String, told: (String, String) -> Unit): Map<String, SaveItemFate> {
            sent += "trash"
            if (offline) throw Unreachable()
            val fates = ids.associateWith { id ->
                when {
                    held -> SaveItemFate.HELD
                    denied -> SaveItemFate.DENIED
                    id in refuse -> SaveItemFate.REFUSED
                    id in unreachable -> SaveItemFate.GONE
                    live.remove(id) -> { trashed += id; trashedAt[id] = "trash-${++trashings}"; told(id, trashedAt.getValue(id)); SaveItemFate.DONE }
                    id in trashed -> SaveItemFate.DONE
                    else -> SaveItemFate.GONE
                }
            }
            afterTrash?.invoke()
            return fates
        }
        override fun purge(ids: List<String>, made: Map<String, MadeAndTrashed>?, workspaceId: String) = ids.also { sent += "purge"; beforePurge?.invoke() }.associateWith { id ->
            // An item a test only says is there (a row's) sits in the run's folder, as it was made.
            val now = (live + trashed).map { changed[it] ?: MadeItem(it, places[it] ?: "f", 1u, versions[it]) }
            when {
                // A server from before it could tell refuses the whole request, and deletes nothing.
                made != null && tooOld -> SaveItemFate.UNCHECKED
                id in busy -> SaveItemFate.REFUSED
                made != null && id in trashed && !stillMade(id, made[id], trashedAt[id], now) -> SaveItemFate.CHANGED
                trashed.remove(id) -> { purged += id; SaveItemFate.DONE }
                id in live -> SaveItemFate.PUT_BACK
                else -> SaveItemFate.GONE
            }
        }
        override fun mayPurge(workspaceId: String): Boolean? = member.also { sent += "may-purge" }
        /* The folder each item was made in, the version each file was made with, and an item as someone changed it since. */
        val places = HashMap<String, String>()
        val versions = HashMap<String, String>()
        val changed = HashMap<String, MadeItem>()
        var tooOld = false
        var beforePurge: (() -> Unit)? = null
        /* When each item went to the Trash: every time it does is another time. */
        val trashedAt = HashMap<String, String>()
        private var trashings = 0
        /* Someone takes `id` out of the Trash, and may put it there again. */
        fun putBack(id: String, again: Boolean = false) {
            if (again) trashedAt[id] = "trash-${++trashings}" else { trashed -= id; live += id }
        }
        /* Someone else's item, put there since. */
        fun add(id: String, folder: String) { live += id; places[id] = folder }
        fun change(id: String, parent: String? = null, metadataVersion: UInt = 1u, version: String? = null) {
            changed[id] = MadeItem(id, parent ?: places[id] ?: "f", metadataVersion, version ?: versions[id])
        }
    }

    @Test
    fun aReadOnlyFamilyFolderRefusesTheRunBeforeAnythingIsMade() {
        val writer = FakeWriter().apply { refusal = FamilyWords.UNAVAILABLE }
        val rows = journal()
        val refused = assertThrows(SaveRefused::class.java) { SaveRun.start(writer, listOf(opened("fam")), listOf(PlannedResult.Known(1uL, true)), rows) }
        assertEquals(SaveRefused.Reason.READ_ONLY, refused.reason)
        assertTrue(rows.list().isEmpty())
        assertTrue(writer.uploads.isEmpty())
    }

    @Test
    fun aRunThatDoesNotFitIsRefusedByTheCoresEstimateAndOneThatFitsExactlyStarts() {
        val results = listOf(PlannedResult.Known(5_000_000uL, true), PlannedResult.FromSources(2_000_000uL, false))
        val needed = runEstimate(results)
        val refused = assertThrows(SaveRefused::class.java) { SaveRun.start(FakeWriter(SaveRoom.Own(needed.toLong() - 1)), listOf(opened("f")), results, journal()) }
        assertEquals(SaveRefused.Reason.NO_ROOM, refused.reason)
        assertEquals(needed, refused.needed)
        assertEquals(needed.toLong() - 1, refused.free)
        val rows = journal()
        val run = SaveRun.start(FakeWriter(SaveRoom.Family(needed.toLong())), listOf(opened("f")), results, rows)
        assertEquals(listOf(run.id), rows.list().map { it.id })
    }

    @Test
    fun aResultPlannedWithoutAThumbnailMayNotCarryOne() {
        val run = SaveRun.start(FakeWriter(), listOf(opened("f")), listOf(PlannedResult.Known(1uL, false)), journal())
        // Refused before anything is sent: not a stop, nothing cleaned up, and the run goes on.
        assertThrows(SaveRunRefusal::class.java) { run.file(byteArrayOf(1), "a.png", "image/png", own, thumbnail = byteArrayOf(9)) }
        run.file(byteArrayOf(1), "b.png", "image/png", own)
    }

    @Test
    fun aStreamedResultLandsAsItCameAndOneWhoseStreamFailsLandsNothing() {
        val writer = FakeWriter()
        val run = SaveRun.start(writer, listOf(opened("f")), listOf(PlannedResult.Known(10uL, false)), journal())
        val bytes = ByteArray(10) { it.toByte() }
        val stream = EntryStream(10, capacity = 4)
        // Written a few bytes at a time as the core would, on a thread of its own.
        Thread {
            for (at in 0 until 10 step 3) runCatching { stream.write(bytes.copyOfRange(at, minOf(at + 3, 10))) }
            stream.finish()
        }.start()
        run.file(stream, "big.bin", null, own)
        assertTrue(bytes.contentEquals(writer.streamed.single()))
        assertEquals(setOf("node-1"), writer.live)

        // The entry turns out damaged after its first bytes: the upload is aborted, nothing lands, the run stops.
        val failing = EntryStream(10, capacity = 4)
        Thread {
            runCatching { failing.write(bytes.copyOfRange(0, 6)) }
            failing.abandon(com.hushos.core.ArchiveException.Refused("crc"))
        }.start()
        assertThrows(SaveRunStopped::class.java) { run.file(failing, "bad.bin", null, own) }
        // Aborted (by the upload, and again by the stop's clean-up), never completed.
        assertEquals(setOf("up-2"), writer.aborted.toSet())
        assertTrue("up-2" !in writer.finished)
        assertEquals(1, writer.streamed.size)
        // All or nothing: the file that landed first goes with the stop.
        assertTrue(writer.live.isEmpty())
    }

    @Test
    fun eachResultTakesTheNextFreeNameAndNeverReplaces() {
        val writer = FakeWriter().apply { names = listOf("report.pdf", "Report (2).pdf") }
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        run.file(byteArrayOf(1), "report.pdf", null, own)
        run.file(byteArrayOf(1), "REPORT.pdf", null, own)
        assertEquals(listOf("report (3).pdf", "REPORT (4).pdf"), writer.uploads.map { it.first })
        assertTrue(writer.uploads.all { it.second == null })
    }

    @Test
    fun eachResultIsSignedByItsOwnSourcesTheWeakestOfThem() {
        val writer = FakeWriter()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        val verified = SaveSource.OfFile(Integrity.VERIFIED, Integrity.VERIFIED, fromLink = false, sent = emptyMap())
        run.file(byteArrayOf(1), "a", null, SaveSources.From(listOf(verified)))
        run.file(byteArrayOf(1), "b", null, SaveSources.From(listOf(verified,
            SaveSource.OfFolder(Integrity.VERIFIED, listOf(SaveSource.OfFile(Integrity.VERIFIED, Integrity.UNKNOWN_SIGNER, fromLink = false, sent = emptyMap()))))))
        run.file(byteArrayOf(1), "c", null, SaveSources.From(listOf(SaveSource.of(Prior.FROM_LINK, emptyMap()))))
        run.file(byteArrayOf(1), "d", null, own)
        val copies = writer.uploads.map { it.third }
        assertEquals(Prior(Integrity.VERIFIED, Integrity.VERIFIED), copies[0])
        assertEquals(Integrity.UNKNOWN_SIGNER, copies[1]!!.version)
        assertEquals(Prior(Integrity.SAVED_FROM_LINK, Integrity.SAVED_FROM_LINK), copies[2])
        assertEquals(null, copies[3])
        assertThrows(Exception::class.java) { run.file(byteArrayOf(1), "e", null, SaveSources.From(emptyList())) }
    }

    /* The web's cases (packages/drive/src/save-runs.test.ts). */
    @Test
    fun whatIsMadeFromAFileThatCameThroughALinkSaysSoToo() {
        val writer = FakeWriter()
        val doc = opened("doc", parent = "f", version = "v1")
        val run = SaveRun.start(writer, listOf(opened("f"), doc), emptyList(), journal())
        fun of(vararg attributes: Pair<String, String>) = SaveSource.of(Prior(Integrity.VERIFIED, Integrity.VERIFIED), mapOf("x-other" to "1", *attributes))
        fun inside(vararg within: SaveSource) = SaveSource.OfFolder(Integrity.VERIFIED, within.toList())
        val mine = of()
        val erik = of("sent-link" to "l1", "sent-name" to "Erik")
        val mia = of("sent-link" to "l1", "sent-name" to "Mia")
        val again = of("sent-link" to "l2", "sent-name" to "Erik")
        val zip = "application/zip"
        val pdf = "application/pdf"
        val nameless = mapOf("sent-link" to "l1", "sent-made" to "1")
        val whole = nameless + ("sent-name" to "Erik")
        val cases = listOf(
            // Out of a marked archive, whatever it is; and out of one that was made itself.
            Triple(listOf(erik), null, whole),
            Triple(listOf(of(*whole.toList().toTypedArray())), null, whole),
            Triple(listOf(mine), null, emptyMap()),
            // A zip can hold a program: one marked file in it is enough, however deep.
            Triple(listOf(mine, erik), zip, nameless),
            Triple(listOf(inside(mine, erik)), zip, nameless),
            Triple(listOf(inside(erik), erik), zip, whole),
            Triple(listOf(erik, again), zip, nameless),
            Triple(listOf(inside()), zip, emptyMap()),
            // A PDF of somebody's own photos and one that was sent is theirs.
            Triple(listOf(erik, mine), pdf, emptyMap()),
            Triple(listOf(erik, mia), pdf, nameless),
            // Of two links neither is the one it came through.
            Triple(listOf(erik, again), pdf, emptyMap()),
        )
        for ((sources, mime) in cases) run.file(byteArrayOf(1), "a", mime, SaveSources.From(sources))
        // A new version keeps its file's own.
        run.version(byteArrayOf(1), doc, opened("f"), "v1", SaveSources.From(listOf(erik)))
        assertEquals(cases.map { it.third } + emptyMap<String, String>(), writer.said)
    }

    /* A stale version gives back its thumbnail's room: Save on top or Save as a copy may carry the same thumbnail. */
    @Test
    fun aStaleVersionGivesBackItsThumbnailsRoom() {
        val writer = FakeWriter().apply { answers.add { throw SaveStale("v-theirs") } }
        val doc = opened("doc", parent = "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc), listOf(PlannedResult.Known(1uL, true)), journal())
        val thumb = byteArrayOf(9, 9)
        assertEquals(VersionSaved.Stale("v-theirs"), run.version(byteArrayOf(1), doc, opened("f"), "v1", own, thumbnail = thumb))
        // Save on top, with the same thumbnail, within the one planned.
        run.version(byteArrayOf(1), doc, opened("f"), "v-theirs", own, thumbnail = thumb)
        assertEquals(2, writer.uploads.size)
    }

    @Test
    fun aVersionSomeoneElseBeatIsStaleAndTheRunGoesOn() {
        val writer = FakeWriter().apply { answers.add { throw SaveStale("v-theirs") } }
        val rows = journal()
        val doc = opened("doc", parent = "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc), emptyList(), rows)
        assertEquals(VersionSaved.Stale("v-theirs"), run.version(byteArrayOf(1), doc, opened("f"), "v1", own))
        assertEquals(emptyList<String>(), rows.list().single().nodeIds)
        run.file(byteArrayOf(2), "after.txt", null, own)
        run.finish()
        assertTrue(writer.trashed.isEmpty())
        assertTrue(rows.list().isEmpty())
    }

    @Test
    fun aVersionThatLandedBeforeACancelIsKeptAndSaidSo() {
        val writer = FakeWriter()
        val doc = opened("doc", parent = "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc, opened("f")), emptyList(), journal())
        run.version(byteArrayOf(1), doc, opened("f"), "v1", own)
        val stopped = run.cancel()
        assertEquals(1, stopped.keptVersions)
        assertFalse(stopped.message!!.contains("Nothing was saved"))
        assertTrue(stopped.message!!.contains("was kept"))
    }

    @Test
    fun aKeyOnlyRefusalLooksTheFileUpAgainAndSealsAfreshKeepingTheVersionItStartedFrom() {
        val writer = FakeWriter().apply {
            answers.add { throw SaveRekeyed() }
            fresh = { file -> opened(file.id, parent = "f", version = "v1", keyEpoch = 7uL) }
        }
        val doc = opened("doc", parent = "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc), emptyList(), journal(), pause = {})
        assertTrue(run.version(byteArrayOf(1), doc, opened("f"), "v1", own) is VersionSaved.Saved)
        assertEquals(listOf(1uL, 7uL), writer.uploads.map { it.second!!.node.keyEpoch })
        assertEquals(listOf("v1", "v1"), writer.startedFrom)
        // A family key change waited out refreshes the file too (Codex: a stale keyEpoch would be refused forever).
        val family = FakeWriter().apply {
            answers.add { throw KeyChangeConflict(ApiError(409, "changed", "conflict", JSONObject().put("conflicted", true))) }
            fresh = { file -> opened(file.id, parent = "f", version = "v1", keyEpoch = 9uL) }
        }
        SaveRun.start(family, listOf(doc), emptyList(), journal(), pause = {}).version(byteArrayOf(1), doc, opened("f"), "v1", own)
        assertEquals(listOf(1uL, 9uL), family.uploads.map { it.second!!.node.keyEpoch })
        // Its file gone from the folder by the next look: stale, never a new file there.
        val gone = FakeWriter().apply {
            answers.add { throw SaveRekeyed() }
            fresh = { null }
        }
        assertEquals(VersionSaved.Stale(null), SaveRun.start(gone, listOf(doc), emptyList(), journal(), pause = {}).version(byteArrayOf(1), doc, opened("f"), "v1", own))
    }

    /*
     * One version per editing session (docs/editing-design.md section 3): an editor's version carries its session to the
     * writer; an amend the server refuses for the amend alone (AmendRefused) is saved as a new version in the same session.
     * A key that moved (SaveRekeyed) keeps the amend however often it comes: dropping it would publish a plain version,
     * which purges the version from before the session. Fails if the session is dropped, a refused amend fails the save,
     * or a key change loses the amend.
     */
    @Test
    fun anAmendRefusedForTheAmendAloneIsSavedAsANewVersionAndAKeyChangeKeepsIt() {
        val writer = FakeWriter().apply { answers.add { throw AmendRefused() } }
        val doc = opened("doc", parent = "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc), emptyList(), journal(), pause = {})
        assertTrue(run.version(byteArrayOf(1), doc, opened("f"), "v1", own, editSession = EditSessionSave("session-1", "v1")) is VersionSaved.Saved)
        assertEquals(listOf("session-1", "session-1"), writer.sessions.map { it?.id })
        assertEquals(listOf("v1", null), writer.sessions.map { it?.amends })
        val rekeyed = FakeWriter().apply {
            answers.add { throw SaveRekeyed() }
            answers.add { throw SaveRekeyed() }
            fresh = { file -> opened(file.id, parent = "f", version = "v1") }
        }
        SaveRun.start(rekeyed, listOf(doc), emptyList(), journal(), pause = {})
            .version(byteArrayOf(1), doc, opened("f"), "v1", own, editSession = EditSessionSave("session-1", "v1"))
        assertEquals(listOf("v1", "v1", "v1"), rekeyed.sessions.map { it?.amends })
        // A tool's version names none.
        val tool = FakeWriter()
        SaveRun.start(tool, listOf(doc), emptyList(), journal()).version(byteArrayOf(1), doc, opened("f"), "v1", own)
        assertEquals(listOf<EditSessionSave?>(null), tool.sessions)
    }

    @Test
    fun aCancelDeletesForeverWhatWasPublishedAndTheRowGoes() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        assertEquals(listOf("node-1"), rows.list().single().nodeIds)
        val stopped = run.cancel()
        assertEquals(SaveCleanup.DELETED, stopped.cleanup)
        assertEquals(SaveRuns.CANCELLED, stopped.message)
        assertEquals(setOf("node-1"), writer.purged)
        assertTrue(rows.list().isEmpty())
        assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "b", null, own) }
    }

    @Test
    fun aSecondStopWaitsForTheFirstsOutcomeAndWaitingNeverWaitsOnTheNetwork() {
        val writer = FakeWriter()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        run.file(byteArrayOf(1), "a", null, own)
        val inTrash = CountDownLatch(1)
        val release = CountDownLatch(1)
        val slow = object : SaveRunWriter by writer {
            override fun trash(ids: List<String>, workspaceId: String, told: (String, String) -> Unit): Map<String, SaveItemFate> {
                inTrash.countDown()
                release.await(5, TimeUnit.SECONDS)
                return writer.trash(ids, workspaceId, told)
            }
        }
        val slowRun = SaveRun.start(slow, listOf(opened("f")), emptyList(), journal())
        slowRun.file(byteArrayOf(1), "b", null, own)
        val pool = Executors.newFixedThreadPool(2)
        val first = pool.submit<SaveRunStopped> { slowRun.cancel() }
        assertTrue(inTrash.await(5, TimeUnit.SECONDS))
        val second = pool.submit<SaveRunStopped> { slowRun.cancel() }
        // While the clean-up is on the network, the run still answers at once.
        assertEquals(0, slowRun.waiting())
        release.countDown()
        assertEquals(SaveCleanup.DELETED, first.get(5, TimeUnit.SECONDS).cleanup)
        assertEquals(SaveCleanup.DELETED, second.get(5, TimeUnit.SECONDS).cleanup)
        pool.shutdown()
        run.cancel()
    }

    @Test
    fun aResultHandedInWhileTheFolderWasListedAndTheRunStoppedNeverUploads() {
        val writer = FakeWriter()
        val listing = CountDownLatch(1)
        val go = CountDownLatch(1)
        writer.listing = { listing.countDown(); go.await(5, TimeUnit.SECONDS) }
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        val pool = Executors.newSingleThreadExecutor()
        val late = pool.submit<Opened> { run.file(byteArrayOf(1), "late", null, own) }
        assertTrue(listing.await(5, TimeUnit.SECONDS))
        run.cancel()
        go.countDown()
        val thrown = runCatching { late.get(5, TimeUnit.SECONDS) }.exceptionOrNull()
        assertTrue(thrown?.cause is SaveRunStopped)
        assertTrue(writer.uploads.isEmpty())
        pool.shutdown()
    }

    @Test
    fun aNoRoomInSomeoneElsesShareStopsTheRunUnfiguredAndOnlyTrashes() {
        val writer = FakeWriter(room = SaveRoom.Shared).apply {
            member = false
            answers.add { }
            answers.add { throw ApiError(402, "There isn’t enough room. 12 MB free.") }
        }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("shared")), listOf(PlannedResult.Known(1uL shl 50, true)), rows)
        run.file(byteArrayOf(1), "a", null, own)
        val stopped = assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "b", null, own) }
        assertEquals(SaveRunStopped.Reason.NO_ROOM, stopped.reason)
        assertEquals(SaveRuns.NO_ROOM_SHARED, stopped.message)
        assertFalse(stopped.message!!.contains("12 MB"))
        assertEquals(SaveCleanup.TRASHED, stopped.cleanup)
        // node-2 never landed (the trash finds nothing there); node-1 did, and goes to the owner's Trash only.
        assertEquals(setOf("node-1"), writer.trashed)
        assertTrue(writer.purged.isEmpty())
        assertTrue("up-2" in writer.aborted)
        assertTrue(rows.list().isEmpty())
    }

    @Test
    fun unknownFiguresInThePersonsOwnSpaceNeverSaySharedFolder() {
        val writer = FakeWriter(room = SaveRoom.Own(null)).apply { answers.add { throw ApiError(402, "No room") } }
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        assertEquals(SaveRuns.NO_ROOM, assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own) }.message)
    }

    @Test
    fun aFolderTheRunMadeGoesAsOne() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val made = run.folder("Archive", own)
        run.file(byteArrayOf(1), "inside.txt", null, own, folder = made)
        assertEquals(listOf(made.id), rows.list().single().nodeIds)
        run.cancel()
        assertEquals(setOf(made.id), writer.purged)
    }

    /*
     * Deleting a folder forever takes everything in it, and a file its versions: whatever isn't what the run made any more is
     * left in the Trash, whole, and said so; the run's other results still go. Fails if a file someone moved into the run's
     * folder, or a newer version they saved of one in it, is deleted for good by a Cancel.
     */
    @Test
    fun aCancelDeletesForeverOnlyWhatIsStillWhatTheRunMade() {
        class Case(val what: String, val cleanup: SaveCleanup, val purged: Set<String>, val meanwhile: (FakeWriter) -> Unit)
        for (case in listOf(
            Case("nothing since", SaveCleanup.DELETED, setOf("made-Archive", "node-2")) {},
            Case("theirs in it", SaveCleanup.KEPT_IN_TRASH, setOf("node-2")) { it.add("theirs", "made-Archive") },
            Case("theirs in a folder inside it", SaveCleanup.KEPT_IN_TRASH, setOf("node-2")) { it.add("theirs", "made-Photos") },
            Case("a newer version inside", SaveCleanup.KEPT_IN_TRASH, setOf("node-2")) { it.change("node-1", version = "ver-theirs") },
            Case("a file inside renamed", SaveCleanup.KEPT_IN_TRASH, setOf("node-2")) { it.change("node-1", metadataVersion = 2u) },
            Case("a newer version of the file beside it", SaveCleanup.KEPT_IN_TRASH, setOf("made-Archive")) { it.change("node-2", version = "ver-theirs") },
            Case("the file beside it moved into it", SaveCleanup.KEPT_IN_TRASH, emptySet()) { it.change("node-2", parent = "made-Archive") },
            Case("a server from before it could tell", SaveCleanup.UNCHECKED_IN_TRASH, emptySet()) { it.tooOld = true },
        )) {
            val writer = FakeWriter()
            val rows = journal()
            val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
            val made = run.folder("Archive", own)
            val inner = run.folder("Photos", own, made)
            run.file(byteArrayOf(1), "inside.txt", null, own, folder = inner)
            run.file(byteArrayOf(1), "beside.txt", null, own)
            case.meanwhile(writer)
            val stopped = run.cancel()
            assertEquals(case.what, case.cleanup, stopped.cleanup)
            assertEquals(case.what, case.purged, writer.purged)
            assertEquals(case.what, when (case.cleanup) {
                SaveCleanup.DELETED -> SaveRuns.CANCELLED
                SaveCleanup.KEPT_IN_TRASH -> "Cancelled. It may have changed, so it’s in the Trash, not deleted."
                else -> "Cancelled. HushOS couldn’t check it, so it’s in the Trash, not deleted."
            }, stopped.message)
            assertTrue(case.what, rows.list().isEmpty())
        }
    }

    /*
     * What a clean-up couldn't finish with is in the Trash by its doing: put back by someone before the next one, it is left
     * where they put it, and trashed again by them it stays in the Trash. Fails if the next launch's Delete moves it back to
     * the Trash, or deletes it for good there.
     */
    @Test
    fun whatACleanUpLeftInTheTrashAndSomeonePutBackIsLeftToThem() {
        for (again in listOf(false, true)) {
            val writer = FakeWriter()
            val rows = journal()
            val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
            val made = run.folder("Archive", own)
            writer.busy += made.id
            assertEquals(SaveCleanup.LEFT, run.cancel().cleanup)
            writer.busy -= made.id
            writer.putBack(made.id, again)
            val trashes = writer.sent.count { it == "trash" }
            assertEquals(if (again) SaveCleanup.KEPT_IN_TRASH else SaveCleanup.PUT_BACK, SaveRuns.cleanUp(rows.list().single(), writer, rows))
            assertEquals(trashes, writer.sent.count { it == "trash" })
            assertEquals(!again, made.id in writer.live)
            assertTrue(writer.purged.isEmpty())
            assertTrue(rows.list().isEmpty())
        }
    }

    /* What one batch of a trash moved is kept though the next got no answer, so it is never trashed again once put back. */
    @Test
    fun whatOneBatchTrashedIsKeptThoughTheNextGotNoAnswer() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val made = run.folder("Archive", own)
        writer.afterTrash = { throw Unreachable() }
        assertEquals(SaveCleanup.LEFT, run.cancel().cleanup)
        writer.afterTrash = null
        writer.putBack(made.id)
        assertEquals(SaveCleanup.PUT_BACK, SaveRuns.cleanUp(rows.list().single(), writer, rows))
        assertTrue(made.id in writer.live)
    }

    /* Put back while the run was still being cancelled: said to be there, never "Nothing was saved". */
    @Test
    fun aFolderPutBackAsItsRunWasCancelledIsSaidToBeThere() {
        val writer = FakeWriter()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        val made = run.folder("Archive", own)
        writer.beforePurge = { writer.putBack(made.id) }
        val stopped = run.cancel()
        assertEquals(SaveCleanup.PUT_BACK, stopped.cleanup)
        assertEquals("Cancelled. Some of it was put back from the Trash.", stopped.message)
        assertTrue(made.id in writer.live)
    }

    /*
     * A file that finished just as the run was cancelled, its answer not here yet, is one the run made: its folder still goes.
     * Fails if a cancel near a file's end leaves every folder in the Trash.
     */
    @Test
    fun anUploadFinishedAsTheRunWasCancelledStillCountsAsMade() {
        val writer = FakeWriter()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        val made = run.folder("Archive", own)
        // Published, then the cancel, then the answer.
        writer.landing = {
            writer.finished += "up-1"
            writer.add("node-1", made.id)
            writer.versions["node-1"] = "ver-1"
            assertEquals(SaveCleanup.DELETED, run.cancel().cleanup)
        }
        assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own, folder = made) }
        assertEquals(setOf(made.id), writer.purged)
    }

    /*
     * An interrupted run's row says what the run made, so it is deleted from the row alone while that is all there is; one
     * that doesn't say (from before rows did) is left in the Trash, and one offered again with how many items it holds goes
     * with them, as the person was told. Fails if a Delete at the next launch takes what someone put there since.
     */
    @Test
    fun anInterruptedRunIsDeletedForeverOnlyAsItsRowSaysItWasMadeOrToldOf() {
        class Case(val holds: Int?, val says: Boolean, val added: Boolean, val cleanup: SaveCleanup)
        for (case in listOf(Case(null, true, false, SaveCleanup.DELETED), Case(null, true, true, SaveCleanup.KEPT_IN_TRASH),
            Case(null, false, false, SaveCleanup.KEPT_IN_TRASH), Case(1, false, true, SaveCleanup.DELETED))) {
            val writer = FakeWriter()
            val rows = journal()
            val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
            val made = run.folder("made", own)
            run.file(byteArrayOf(1), "a", null, own, folder = made)
            // The process gone: its row as the disk has it, read by the next launch.
            val left = rows.list().single()
            run.abandon()
            rows.put(left.copy(launch = "an-earlier-launch", holds = case.holds, made = if (case.says) left.made else emptyMap()))
            if (case.added) writer.add("theirs", made.id)
            val row = SaveRuns.interrupted(rows, writer).single()
            assertEquals(case.cleanup, SaveRuns.cleanUp(row, writer, rows))
            assertEquals(if (case.cleanup == SaveCleanup.DELETED) setOf(made.id) else emptySet<String>(), writer.purged)
            assertTrue(rows.list().isEmpty())
        }
    }

    /* A tool that fails says its own reason and, beside it, that what it had made is in the Trash, not gone. */
    @Test
    fun aFailedToolSaysWhatStayedInTheTrash() {
        val kept = SaveRunStopped(SaveRunStopped.Reason.CANCELLED, SaveRuns.words(SaveRunStopped.Reason.CANCELLED, false, null, 0,
            remains = SaveCleanup.KEPT_IN_TRASH), SaveCleanup.KEPT_IN_TRASH)
        for (said in listOf(PdfPages.afterStop(ImagesPdfRefused("Too large."), kept), ImageConvert.stoppedWith(ImageConvertRefused("Too large."), kept))) {
            assertTrue(said.message.orEmpty().startsWith("Too large."))
            assertTrue(said.message.orEmpty().contains(SaveRuns.CHANGED_IN_TRASH))
        }
    }

    @Test
    fun aKeyChangeStillWalkingTheFolderIsWaitedOutNotFailed() {
        val writer = FakeWriter().apply { answers.add { throw ApiError(409, "Finishing a key change…", "rotating") } }
        var pauses = 0
        val run = SaveRun.start(writer, listOf(opened("fam")), emptyList(), journal(), pause = { pauses++ })
        assertEquals("node-2", run.file(byteArrayOf(1), "a", null, own).id)
        assertEquals(1, pauses)
    }

    @Test
    fun perItemRefusalsABusyPurgeOrNoAnswerKeepTheRow() {
        for (breakIt in listOf<(FakeWriter) -> Unit>({ it.refuse += "node-1" }, { it.busy += "node-1" }, { it.offline = true })) {
            val writer = FakeWriter()
            val rows = journal()
            val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
            run.file(byteArrayOf(1), "a", null, own)
            breakIt(writer)
            val stopped = run.cancel()
            assertEquals(SaveCleanup.LEFT, stopped.cleanup)
            // A published file left behind: what may remain is said, never that nothing was saved.
            assertEquals("Cancelled. Some of it may be left, here or in the Trash. Delete it if you don’t need it.", stopped.message)
            assertEquals(listOf(listOf("node-1")), rows.list().map { it.nodeIds })
        }
    }

    /*
     * A row another launch left with nothing made is never offered: it goes quietly, its uploads left to the reservations
     * ledger, which lets them go.
     */
    @Test
    fun aRowWithNothingMadeIsNeverOfferedAndGoes() {
        val writer = FakeWriter()
        val rows = journal()
        rows.put(SaveRunRow("versions", "ws", emptyList(), listOf("up-x"), 1L, "an-earlier-launch", account = "me"))
        rows.put(SaveRunRow("empty", "ws", emptyList(), emptyList(), 1L, "an-earlier-launch", account = "me"))
        rows.put(SaveRunRow("made", "ws", listOf("node-x"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        assertEquals(listOf("made"), SaveRuns.interrupted(rows, writer).map { it.id })
        assertEquals(listOf("made"), rows.list().map { it.id })
    }

    /* Not found, to someone who isn't a member, is gone only while every folder the run saved into is still found. */
    @Test
    fun notFoundToSomeoneNotAMemberIsGoneOnlyWhileEveryDestinationIsFound() {
        // An editor of two of one owner's folders who lost only the result's: its file still there.
        val writer = FakeWriter().apply { member = false; live += "node-a"; unreachable += "node-a"; unreachable += "dest" }
        val rows = journal()
        val row = SaveRunRow("r", "ws", listOf("node-a"), emptyList(), 1L, "an-earlier-launch", account = "me", destinations = listOf("dest"))
        rows.put(row)
        assertEquals(SaveCleanup.LEFT, SaveRuns.cleanUp(row, writer, rows))
        assertEquals(row, rows.list().single())
        assertTrue("node-a" in writer.live)
        // No destinations named (an older row): not known to be reached either.
        val unnamed = row.copy(id = "u", destinations = emptyList())
        rows.put(unnamed)
        assertEquals(SaveCleanup.LEFT, SaveRuns.cleanUp(unnamed, writer, rows))
        assertEquals(unnamed, rows.list().single { it.id == "u" })
        // Every destination still found: the person reaches them, so "not found" is gone.
        val reached = FakeWriter().apply { member = false; live += "dest" }
        val again = journal()
        again.put(row)
        assertEquals(SaveCleanup.NOTHING, SaveRuns.cleanUp(row, reached, again))
        assertTrue(again.list().isEmpty())
        // A member reaches all of the space: gone, without looking.
        val member = FakeWriter()
        val theirs = journal()
        theirs.put(row.copy(destinations = emptyList()))
        assertEquals(SaveCleanup.NOTHING, SaveRuns.cleanUp(row.copy(destinations = emptyList()), member, theirs))
        // A run's row names the folders it saves into.
        val run = SaveRun.start(member, listOf(opened("f")), emptyList(), theirs)
        assertEquals(listOf("f"), theirs.list().single { it.id == run.id }.destinations)
        run.finish()
    }

    /* A waiting folder found in the Trash is never said to hold nothing. */
    @Test
    fun aWaitingFolderFoundInTheTrashIsNeverSaidToHoldNothing() {
        val writer = FakeWriter().apply { trashed += "slow"; uncounted += "slow"; live += "full"; items["full"] = 2 }
        val rows = journal()
        rows.put(SaveRunRow("answered", "ws", listOf("slow", "full"), emptyList(), 1L, "an-earlier-launch", uncertain = mapOf("slow" to 1L),
            chosenDelete = true, account = "me"))
        SaveRuns.interrupted(rows, writer)
        SaveRuns.quietlySettled()
        val seen = rows.list().single()
        assertEquals(2, seen.holds)
        assertTrue(seen.uncounted)
        assertFalse(seen.chosenDelete)
        // Counted alone, a later look says so plainly.
        writer.uncounted -= "slow"
        writer.items["slow"] = 1
        rows.put(seen.copy(chosenDelete = true))
        SaveRuns.interrupted(rows, writer)
        SaveRuns.quietlySettled()
        assertEquals(3, rows.list().single().holds)
        assertFalse(rows.list().single().uncounted)
    }

    /* A sign-out while the interrupted rows are read offers none of them, and looks for none. */
    @Test
    fun aSignOutWhileTheRowsAreReadOffersNone() {
        val epoch = SaveRunJournal.Epoch()
        val rows = journal(epoch)
        val writer = FakeWriter()
        rows.put(SaveRunRow("made", "ws", listOf("node-a"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        rows.put(SaveRunRow("answered", "ws", listOf("slow"), emptyList(), 1L, "an-earlier-launch", uncertain = mapOf("slow" to 1L),
            chosenDelete = true, account = "me"))
        var looks = 0
        writer.looking = { looks++ }
        // Signed out right as the rows were read.
        rows.between = { epoch.end() }
        assertTrue(SaveRuns.interrupted(rows, writer).isEmpty())
        SaveRuns.quietlySettled()
        assertEquals(0, looks)
    }

    /* Another account's row, or one naming none, is never offered, settled, kept, deleted or removed; nothing is sent for it. */
    @Test
    fun anotherAccountsRowIsNeverOfferedSettledKeptOrDeleted() {
        val writer = FakeWriter().apply { live += "node-t"; open += "up-t" }
        val rows = journal()
        // A run's row names the account that made it.
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        assertEquals("me", rows.list().single { it.id == run.id }.account)
        run.finish()
        val theirs = SaveRunRow("theirs", "ws", listOf("node-t"), listOf("up-t"), 1L, "an-earlier-launch", account = "them")
        val nobodys = theirs.copy(id = "nobodys", account = null)
        val finished = theirs.copy(id = "finished", done = true)
        val nodeless = theirs.copy(id = "nodeless", nodeIds = emptyList())
        val answered = theirs.copy(id = "answered", chosenDelete = true, uncertain = mapOf("node-t" to 1L))
        val all = listOf(theirs, nobodys, finished, nodeless, answered)
        for (row in all) rows.put(row)
        assertTrue(SaveRuns.interrupted(rows, writer).isEmpty())
        SaveRuns.quietlySettled()
        // A Delete or a Keep handed one anyway (an older read): as if it weren't there.
        assertEquals(SaveCleanup.NOTHING, SaveRuns.cleanUp(theirs, writer, rows))
        assertEquals(SaveCleanup.NOTHING, SaveRuns.cleanUp(nobodys, writer, rows))
        assertEquals(SaveKeep.GONE, SaveRuns.keep(theirs, writer, rows))
        // Nothing sent, nothing written.
        assertTrue(writer.sent.isEmpty())
        assertTrue(writer.aborted.isEmpty())
        assertTrue("node-t" in writer.live)
        assertEquals(all.map { it.id }.toSet(), rows.list().map { it.id }.toSet())
        for (row in all) assertEquals(row, rows.list().single { it.id == row.id })
        // The same row is that account's own when it is the one signed in.
        writer.account = "them"
        assertEquals(listOf("theirs"), SaveRuns.interrupted(rows, writer).map { it.id })
        SaveRuns.quietlySettled()
        // Nobody signed in: nothing starts.
        writer.account = null
        assertEquals(SaveRunStopped.Reason.SIGNED_OUT, assertThrows(SaveRunStopped::class.java) { SaveRun.start(writer, listOf(opened("f")), emptyList(), rows) }.reason)
    }

    @Test
    fun theNextLaunchFindsAnInterruptedRunDeletesOrKeepsWhatItMadeAndDropsOneItCanNoLongerReach() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        assertTrue(SaveRuns.interrupted(rows, writer).isEmpty())
        val other = SaveRunRow("other", "ws", listOf("node-x"), listOf("up-x"), 1L, "an-earlier-launch", account = "me")
        rows.put(other)
        assertEquals(listOf("other"), SaveRuns.interrupted(rows, writer).map { it.id })
        writer.offline = true
        assertEquals(SaveCleanup.LEFT, SaveRuns.cleanUp(other, writer, rows))
        assertTrue(rows.list().any { it.id == "other" })
        // Keep with no answer (offline, an older server): kept all the same (a done mark, never offered); the server lets an
        // open upload expire.
        assertEquals(SaveKeep.KEPT, SaveRuns.keep(other, writer, rows))
        assertFalse(rows.list().any { it.id == "other" && !it.done })
        assertTrue(SaveRuns.interrupted(rows, writer).none { it.id == "other" })
        writer.offline = false
        rows.put(other)
        writer.denied = true
        assertEquals(SaveCleanup.NO_ACCESS, SaveRuns.cleanUp(other, writer, rows))
        assertFalse(rows.list().any { it.id == "other" })
        writer.denied = false
        rows.put(other)
        assertEquals(SaveKeep.KEPT, SaveRuns.keep(other, writer, rows))
        assertTrue("up-x" in writer.aborted)
        assertFalse(rows.list().any { it.id == "other" && !it.done })
        run.cancel()
    }

    @Test
    fun aSignOutEndsTheJournalNothingIsWrittenAfter() {
        val writer = FakeWriter()
        val session = SaveRunJournal.Epoch()
        val rows = journal(session)
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        // What AccountStore.wipe does through SaveRunJournal.endAccount(), on this journal's own session.
        session.end()
        rows.file.delete()
        // A result handed in after the account was wiped, the sign-out not having reached the run: refused, nothing uploaded,
        // no row written back.
        assertEquals(SaveRunStopped.Reason.SIGNED_OUT, assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own) }.reason)
        assertThrows(SaveRunStopped::class.java) { run.folder("Out", own) }
        assertTrue(writer.uploads.isEmpty())
        assertFalse(rows.file.exists())
        // The real sign-out ends every journal on the account's session.
        val accountJournal = journal(SaveRunJournal.account)
        SaveRunJournal.endAccount(accountJournal.file.parentFile!!)
        assertFalse(accountJournal.live)
    }

    /*
     * A wipe that comes while a write is under way (between its staging file and the rename): it waits for that write under
     * the file's lock, then deletes; the journal, both its rows included, never comes back.
     */
    @Test
    fun aWipeDuringAWriteLeavesNoJournalBehind() {
        val dir = Files.createTempDirectory("save-runs").toFile()
        val rows = SaveRunJournal(File(dir, SaveRunJournal.FILE))
        rows.put(SaveRunRow("one", "ws", listOf("node-1"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        rows.put(SaveRunRow("two", "ws", listOf("node-2"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        var wiper: Thread? = null
        var wipedMidWrite = false
        rows.staged = {
            rows.staged = null
            wiper = Thread { SaveRunJournal.endAccount(dir) }.also { it.start() }
            // Held mid-write: long enough for a wipe that doesn't wait for the lock to delete first.
            wiper!!.join(300)
            wipedMidWrite = !wiper!!.isAlive
        }
        rows.put(SaveRunRow("one", "ws", listOf("node-1", "node-3"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        wiper!!.join(5_000)
        assertFalse("the wipe deleted the journal while a write was under way", wipedMidWrite)
        assertFalse(File(dir, SaveRunJournal.FILE).exists())
        assertFalse(rows.live)
    }

    @Test
    fun aNewFileRefusedForAKeyChangeIsSealedAgainUnderTheFolderAsTheServerHoldsItNow() {
        val writer = FakeWriter().apply { answers.add { throw SaveRekeyed() } }
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal(), pause = {})
        run.file(byteArrayOf(1), "a", null, own)
        // Sealed first under the folder as held, then under the folder looked up again.
        assertEquals(listOf(1uL, 2uL), writer.folderEpochs)
        assertEquals(1, writer.refreshes)
    }

    @Test
    fun aResultFolderWaitsOutAKeyChangeAsItsUploadsDo() {
        val writer = FakeWriter().apply { folderAnswers.add { throw ApiError(409, "Finishing a key change…", "rotating") } }
        val run = SaveRun.start(writer, listOf(opened("fam")), emptyList(), journal(), pause = {})
        assertEquals("made-Archive", run.folder("Archive", own).id)
        assertEquals(listOf(1uL, 2uL), writer.folderEpochs)
    }

    @Test
    fun aLateFolderThatCannotBeRemovedIsAddedToTheRowAFailedCleanUpKept() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        val making = CountDownLatch(1)
        val go = CountDownLatch(1)
        writer.making = { making.countDown(); go.await(5, TimeUnit.SECONDS) }
        val pool = Executors.newFixedThreadPool(2)
        val folder = pool.submit<Opened> { run.folder("Archive", own) }
        assertTrue(making.await(5, TimeUnit.SECONDS))
        // The stop's clean-up fails for the file it made and for the folder, whose creation it waits for.
        writer.refuse += "node-1"
        writer.refuse += "made-Archive"
        val cancelling = pool.submit<SaveRunStopped> { run.cancel() }
        Thread.sleep(50)
        go.countDown()
        assertEquals(SaveCleanup.LEFT, cancelling.get(5, TimeUnit.SECONDS).cleanup)
        runCatching { folder.get(5, TimeUnit.SECONDS) }
        assertEquals(listOf(listOf("node-1", "made-Archive")), rows.list().map { it.nodeIds })
        pool.shutdown()
    }

    @Test
    fun aSignOutAbandonsLiveRunsAndOneThatLandsAfterDeletesNothing() {
        val writer = FakeWriter()
        val landing = CountDownLatch(1)
        val go = CountDownLatch(1)
        writer.landing = { landing.countDown(); go.await(5, TimeUnit.SECONDS) }
        val session = SaveRunJournal.Epoch()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal(session))
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<Opened> { run.file(byteArrayOf(1), "a", null, own) }
        assertTrue(landing.await(5, TimeUnit.SECONDS))
        // What AccountStore.wipe does through SaveRuns.abandonAll(), on this run's own session.
        SaveRuns.abandonAll(session)
        go.countDown()
        val thrown = runCatching { saving.get(5, TimeUnit.SECONDS) }.exceptionOrNull()?.cause
        assertEquals(SaveRunStopped.Reason.SIGNED_OUT, (thrown as SaveRunStopped).reason)
        assertTrue(writer.trashed.isEmpty())
        assertTrue(writer.aborted.isEmpty())
        pool.shutdown()
    }

    /*
     * A completion that named another item than the one written (ResultLanded): never handed to the tool as an exception that
     * means success. The run stops: a new version, landed, is kept and said so; a new file goes with the rest.
     */
    @Test
    fun aCompletionNamingAnotherItemStopsTheRunKeepingAVersionAndRemovingAFile() {
        val doc = opened("doc", parent = "f", version = "v1")
        val writer = FakeWriter().apply {
            answers.add { n -> open -= "up-$n"; finished += "up-$n"; throw ResultLanded("doc", IllegalStateException("another item")) }
        }
        val run = SaveRun.start(writer, listOf(doc), emptyList(), journal())
        val stopped = assertThrows(SaveRunStopped::class.java) { run.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
        assertEquals(SaveRunStopped.Reason.FAILED, stopped.reason)
        assertEquals(1, stopped.keptVersions)
        assertTrue(writer.trashed.isEmpty())

        val files = FakeWriter().apply {
            answers.add { n -> open -= "up-$n"; finished += "up-$n"; live += "node-$n"; versions["node-$n"] = "ver-$n"; throw ResultLanded("node-$n", IllegalStateException("another item")) }
        }
        val rows = journal()
        val next = SaveRun.start(files, listOf(opened("f")), emptyList(), rows)
        assertEquals(SaveCleanup.DELETED, assertThrows(SaveRunStopped::class.java) { next.file(byteArrayOf(1), "a", null, own) }.cleanup)
        assertEquals(setOf("node-1"), files.purged)
        assertTrue(rows.list().isEmpty())
    }

    /* The server still completing a version when the abort's tries ran out: it may land, so nothing says it didn't. */
    @Test
    fun aCompletionSlowerThanTheAbortsTriesKeepsTheRowAndSaysTheVersionMayHaveBeenSaved() {
        val doc = opened("doc", parent = "f", version = "v1")
        val landing = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply {
            completing += "up-1"
            this.landing = { landing.countDown(); go.await(5, TimeUnit.SECONDS) }
        }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(doc), emptyList(), rows)
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<VersionSaved> { run.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
        assertTrue(landing.await(5, TimeUnit.SECONDS))
        val stopped = run.cancel()
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertEquals(0, stopped.keptVersions)
        assertEquals(1, stopped.uncertainVersions)
        assertEquals("Cancelled. A new version may have been saved. Nothing else was saved.", stopped.message)
        assertEquals(listOf(listOf("up-1")), rows.list().map { it.uploadIds })
        go.countDown()
        runCatching { saving.get(5, TimeUnit.SECONDS) }
        pool.shutdown()
    }

    /* A disk that won't take the row: the run never starts, or stops before anything is sent; one refusal is written again. */
    @Test
    fun aRowTheDiskRefusesStopsTheRunBeforeAnythingIsSentAndOneRefusalIsWrittenAgain() {
        val refusing = journal().apply { fault = { throw java.io.IOException("full") } }
        assertEquals(SaveRuns.UNRECORDED, assertThrows(SaveRunStopped::class.java) { SaveRun.start(FakeWriter(), listOf(opened("f")), emptyList(), refusing) }.message)

        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        rows.fault = { throw java.io.IOException("full") }
        val stopped = assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own) }
        assertEquals(SaveRunStopped.Reason.FAILED, stopped.reason)
        assertTrue(stopped.message!!.contains("couldn’t keep a record"))
        // Begun, then refused before a part was sent: never landed, its reservation aborted.
        assertTrue(writer.live.isEmpty())
        assertTrue("up-1" in writer.aborted)

        // One refused write (a moment's failure) is written once more: the run goes on.
        val once = journal()
        val flaky = SaveRun.start(FakeWriter(), listOf(opened("f")), emptyList(), once)
        var refusals = 1
        once.fault = { if (refusals-- > 0) throw java.io.IOException("busy") }
        flaky.file(byteArrayOf(1), "a", null, own)
        assertEquals(listOf("node-1"), once.list().single().nodeIds)
        flaky.finish()
    }

    /* Two runs starting at once through separate journals on one file: neither loses the other's row. */
    @Test
    fun journalsOnOneFileNeverLoseEachOthersRows() {
        val file = Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile()
        val session = SaveRunJournal.Epoch()
        val journals = listOf(SaveRunJournal(file, session), SaveRunJournal(file, session))
        val pool = Executors.newFixedThreadPool(8)
        (0 until 200).map { n -> pool.submit { journals[n % 2].put(SaveRunRow("run-$n", "ws", emptyList(), emptyList(), 1L, "l", account = "me")) } }.forEach { it.get() }
        assertEquals(200, journals[0].list().size)
        (0 until 100).map { n -> pool.submit { journals[n % 2].retire(SaveRunRow("run-$n", "ws", emptyList(), emptyList(), 1L, "l", account = "me")) } }.forEach { it.get() }
        assertEquals((100 until 200).map { "run-$it" }.toSet(), journals[1].list().map { it.id }.toSet())
        pool.shutdown()
    }

    /* A finished run whose row the disk won't remove is marked done, never offered for deletion, and dropped later. */
    @Test
    fun aFinishedRunWhoseRowWontGoIsNeverOfferedForDeletion() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        // Every write that would leave the run's row out is refused.
        rows.fault = { written -> if (written.none { it.id == run.id }) throw java.io.IOException("full") }
        run.finish()
        assertTrue(rows.list().single().done)
        rows.fault = null
        rows.put(SaveRunRow(run.id, "ws", listOf("node-1"), emptyList(), 1L, "an-earlier-launch", done = true, account = "me"))
        rows.put(SaveRunRow("other", "ws", listOf("node-x"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        assertEquals(listOf("other"), SaveRuns.interrupted(rows, writer).map { it.id })
        assertEquals(listOf("other"), rows.list().map { it.id })
        assertTrue("node-1" in writer.live)
    }

    /* A folder's id is on disk before its creation goes out, so one created whose answer was lost is still removed. */
    @Test
    fun aFolderWhoseAnswerWasLostIsStillRemovedByItsRow() {
        val writer = FakeWriter().apply { loseAnswer = true }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        assertEquals(SaveRunStopped.Reason.FAILED, assertThrows(SaveRunStopped::class.java) { run.folder("Out", own) }.reason)
        assertEquals(setOf("made-Out"), writer.purged)
        assertTrue(rows.list().isEmpty())
    }

    /*
     * A folder whose creation got no answer, made by the server after the clean-up looked: the row stays and says so, and the
     * next launch removes it. One the server refused with its reason was never made, and the row goes.
     */
    @Test
    fun aFolderWhoseCreationGotNoAnswerKeepsItsRowUntilTheNextLaunchFindsIt() {
        val writer = FakeWriter().apply { createLater = true }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val stopped = assertThrows(SaveRunStopped::class.java) { run.folder("Out", own) }
        writer.live += writer.later
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertFalse(stopped.message.orEmpty().contains("Nothing was saved"))
        assertTrue(stopped.message.orEmpty().contains(SaveRuns.MAY_BE_LEFT))
        val row = rows.list().single()
        assertEquals(listOf("made-Out"), row.nodeIds)
        assertEquals(SaveCleanup.DELETED, SaveRuns.cleanUp(row, writer, rows))
        assertEquals(setOf("made-Out"), writer.purged)
        assertTrue(rows.list().isEmpty())

        // Its own id already taken (an earlier send of the same request made it): it may exist.
        val twice = FakeWriter().apply { refuseCreation = ApiError(409, "An item with this id already exists.", "conflict") }
        val twiceRows = journal()
        val made = SaveRun.start(twice, listOf(opened("f")), emptyList(), twiceRows)
        assertEquals(SaveCleanup.LEFT, assertThrows(SaveRunStopped::class.java) { made.folder("Out", own) }.cleanup)
        assertEquals(listOf("made-Out"), twiceRows.list().single().nodeIds)

        val refused = FakeWriter().apply { refuseCreation = ApiError(409, "The destination folder is in the trash.", "parent-trashed") }
        val other = journal()
        val second = SaveRun.start(refused, listOf(opened("f")), emptyList(), other)
        val said = assertThrows(SaveRunStopped::class.java) { second.folder("Out", own) }
        assertEquals(SaveCleanup.NOTHING, said.cleanup)
        assertTrue(said.message.orEmpty().endsWith("Nothing was saved."))
        assertTrue(other.list().isEmpty())
    }

    /*
     * A cancel that comes between the folder's id going on disk and its creation going out: the creation is counted in the
     * same turn, so the cancel waits for it and removes the folder, though its answer is lost.
     */
    @Test
    fun aCancelInTheGapBeforeAFoldersCreationIsSentStillWaitsForIt() {
        val writer = FakeWriter().apply { loseAnswer = true }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val pool = Executors.newFixedThreadPool(2)
        var cancel: java.util.concurrent.Future<SaveRunStopped>? = null
        run.registered = {
            cancel = pool.submit<SaveRunStopped> { run.cancel() }
            // Held open: long enough for a cancel that didn't see the creation to finish its clean-up.
            runCatching { cancel!!.get(300, TimeUnit.MILLISECONDS) }
        }
        val folder = pool.submit<Opened> { run.folder("Out", own) }
        runCatching { folder.get(5, TimeUnit.SECONDS) }
        assertEquals(SaveCleanup.DELETED, cancel!!.get(5, TimeUnit.SECONDS).cleanup)
        assertEquals(setOf("made-Out"), writer.purged)
        assertTrue(rows.list().isEmpty())
        pool.shutdown()
    }

    /* A stop waiting for a folder's answer aborts the run's uploads first: none sends a part after the stop began. */
    @Test
    fun aStopWaitingForAFolderAbortsTheRunsUploadsFirst() {
        val making = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply {
            parts = 200
            this.making = { making.countDown(); go.await(5, TimeUnit.SECONDS) }
        }
        val begun = CountDownLatch(1)
        writer.beginning = { begun.countDown() }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val pool = Executors.newFixedThreadPool(3)
        val folder = pool.submit<Opened> { run.folder("Out", own) }
        assertTrue(making.await(5, TimeUnit.SECONDS))
        val file = pool.submit<Opened> { run.file(byteArrayOf(1), "a", null, own) }
        assertTrue(begun.await(5, TimeUnit.SECONDS))
        Thread.sleep(50)
        writer.stopStarted = true
        val cancel = pool.submit<SaveRunStopped> { run.cancel() }
        // The stop waits for the folder; meanwhile the upload would go on sending parts.
        Thread.sleep(300)
        go.countDown()
        cancel.get(5, TimeUnit.SECONDS)
        runCatching { folder.get(5, TimeUnit.SECONDS) }
        runCatching { file.get(5, TimeUnit.SECONDS) }
        // At most the one part already on its way when the stop began.
        assertTrue("${writer.partsAfterStop} parts after the stop began", writer.partsAfterStop <= 1)
        assertTrue(rows.list().isEmpty())
        pool.shutdown()
    }

    /*
     * A journal opened while another writes the same file: it clears a leftover staging file only under the file's lock,
     * so it waits until that write's staging file is renamed over the journal, never deleting it in between.
     */
    @Test
    fun aJournalOpenedMidWriteWaitsBeforeClearingTheStagingFile() {
        val file = Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile()
        val writer = SaveRunJournal(file, SaveRunJournal.Epoch())
        val staging = File(file.parentFile, SaveRunJournal.STAGING)
        var opener: Thread? = null
        var stagedThen = false
        var openedMidWrite = false
        writer.staged = {
            writer.staged = null
            stagedThen = staging.exists()
            opener = Thread { SaveRunJournal(file, SaveRunJournal.Epoch()) }.also { it.start() }
            // Held mid-write: long enough for an open that doesn't wait for the lock to clear the staging file.
            opener!!.join(300)
            openedMidWrite = !opener!!.isAlive
        }
        writer.put(SaveRunRow("run", "ws", listOf("node"), emptyList(), 1L, "now", account = "me"))
        opener!!.join(5_000)
        assertTrue(stagedThen)
        assertFalse("a journal opened mid-write cleared the staging file", openedMidWrite)
        assertEquals(listOf("run"), writer.list().map { it.id })
        assertFalse(staging.exists())
    }

    /*
     * A folder whose creation was on its way when the app ended: the row says so, the next launch doesn't find it and keeps
     * the row, the folder then appears and the launch after removes it. Past the creation window, one still not there was
     * never made.
     */
    @Test
    fun aFolderOnItsWayWhenTheAppEndedKeepsItsRowUntilItAppearsThenGoes() {
        val hold = CountDownLatch(1)
        val writer = FakeWriter().apply { createLater = true; making = { hold.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows, now = { 1_000L })
        val pool = Executors.newSingleThreadExecutor()
        pool.submit { runCatching { run.folder("Out", own) } }
        // The process ends with the creation on its way: the row on disk is all the next launch has.
        var row: SaveRunRow? = null
        repeat(200) { if (row == null) { row = rows.list().firstOrNull { it.nodeIds.isNotEmpty() }; Thread.sleep(5) } }
        val left = row!!.copy(launch = "an-earlier-launch")
        assertEquals(mapOf("made-Out" to 1_000L), left.uncertain)
        // The next launch: the person says delete; not found, the row stays with that answer.
        val later = journal()
        later.put(left)
        assertEquals(listOf(left.id), SaveRuns.interrupted(later, writer, now = 2_000L).map { it.id })
        assertEquals(SaveCleanup.LEFT, SaveRuns.cleanUp(left, writer, later, now = 2_000L))
        assertTrue(later.list().single().chosenDelete)
        // Later launches never ask again while the folder isn't there: they only look for it.
        assertTrue(SaveRuns.interrupted(later, writer, now = 2_500L).isEmpty())
        SaveRuns.quietlySettled()
        assertEquals(1, later.list().size)
        // It lands, and someone fills it: the next launch deletes nothing unasked. The answer goes, and the launch after
        // offers the row again with what the folder holds now.
        writer.live += "made-Out"
        writer.items["made-Out"] = 2
        assertTrue(SaveRuns.interrupted(later, writer, now = 3_000L).isEmpty())
        SaveRuns.quietlySettled()
        assertTrue(writer.purged.isEmpty() && writer.trashed.isEmpty())
        val again = SaveRuns.interrupted(later, writer, now = 3_500L).single()
        assertEquals(listOf("made-Out"), again.nodeIds)
        assertEquals(2, again.holds)
        assertFalse(again.chosenDelete)
        // Not found once CREATION_SETTLE_MS has passed: never made, and the row goes quietly.
        writer.live -= "made-Out"
        later.put(again.copy(chosenDelete = true))
        assertTrue(SaveRuns.interrupted(later, writer, now = 1_000L + SaveRuns.CREATION_SETTLE_MS).isEmpty())
        SaveRuns.quietlySettled()
        assertTrue(later.list().isEmpty())
        hold.countDown()
        pool.shutdown()
    }

    /* The rows to offer come back at once: the quiet looks run on their own thread, after. */
    @Test
    fun theRowsToOfferComeBackBeforeAnyQuietLook() {
        val answer = CountDownLatch(1)
        val writer = FakeWriter().apply { looking = { answer.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        rows.put(SaveRunRow("asked", "ws", listOf("n"), emptyList(), 1L, "an-earlier-launch", account = "me"))
        rows.put(SaveRunRow("answered", "ws", listOf("slow"), emptyList(), 1L, "an-earlier-launch", uncertain = mapOf("slow" to 1L), chosenDelete = true, account = "me"))
        val began = System.nanoTime()
        assertEquals(listOf("asked"), SaveRuns.interrupted(rows, writer, now = 2L).map { it.id })
        assertTrue("interrupted waited for a look", System.nanoTime() - began < 1_000_000_000L)
        answer.countDown()
        SaveRuns.quietlySettled()
    }

    /*
     * finish is refused while a result is still being prepared (its folder being listed), never a success; once finished, a
     * stop removes nothing and new work is refused.
     */
    @Test
    fun finishIsRefusedWhileAResultIsBeingPreparedAndOnceFinishedNothingIsRemoved() {
        val listing = CountDownLatch(1)
        val fail = CountDownLatch(1)
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        writer.listing = { listing.countDown(); fail.await(5, TimeUnit.SECONDS); throw Unreachable() }
        val pool = Executors.newSingleThreadExecutor()
        val next = pool.submit<Opened> { run.file(byteArrayOf(2), "b", null, own, folder = opened("g")) }
        assertTrue(listing.await(5, TimeUnit.SECONDS))
        assertThrows(RunBusy::class.java) { run.finish() }
        // The listing fails: the run was never finished, so it stops all or nothing.
        fail.countDown()
        assertTrue(runCatching { next.get(5, TimeUnit.SECONDS) }.exceptionOrNull()?.cause is SaveRunStopped)
        assertThrows(SaveRunStopped::class.java) { run.finish() }
        pool.shutdown()

        // Finished: a cancel after that removes nothing, and new work is refused.
        val other = FakeWriter()
        val done = SaveRun.start(other, listOf(opened("f")), emptyList(), journal())
        done.file(byteArrayOf(1), "a", null, own)
        done.finish()
        assertEquals(SaveRuns.ALREADY_SAVED, done.cancel().message)
        assertTrue("node-1" in other.live)
        assertThrows(SaveRunRefusal::class.java) { done.file(byteArrayOf(2), "b", null, own) }
    }

    /* Two launches' looks never settle one row twice: the second finds it changed and leaves it. */
    @Test
    fun twoOpensLookForAnAnsweredRowOnce() {
        var looks = 0
        val writer = FakeWriter().apply { live += "slow"; looking = { looks++ } }
        val rows = journal()
        rows.put(SaveRunRow("answered", "ws", listOf("slow"), emptyList(), 1L, "an-earlier-launch", uncertain = mapOf("slow" to 1L), chosenDelete = true, account = "me"))
        SaveRuns.interrupted(rows, writer, now = 2L)
        SaveRuns.interrupted(rows, writer, now = 2L)
        SaveRuns.quietlySettled()
        assertEquals(1, looks)
        val row = rows.list().single()
        assertFalse(row.chosenDelete)
        assertEquals(0, row.holds)
    }

    /* A family manager's pause (403 held) is not lost access: the row stays and says so; the launch after the hold cleans up. */
    @Test
    fun aHeldCleanUpKeepsTheRowAndALaterLaunchCleansUp() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        writer.held = true
        val stopped = run.cancel()
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertEquals("Cancelled. Changes are paused in this family, so what was made is still there.", stopped.message)
        assertTrue("node-1" in writer.live)
        val row = rows.list().single()
        assertEquals(SaveCleanup.LEFT, SaveRuns.cleanUp(row, writer, rows))
        assertEquals(1, rows.list().size)
        writer.held = false
        assertEquals(SaveCleanup.DELETED, SaveRuns.cleanUp(row, writer, rows))
        assertEquals(setOf("node-1"), writer.purged)
        assertTrue(rows.list().isEmpty())
    }

    /* A sign-out while an interrupted run's clean-up trashes: nothing more is sent, no delete forever. */
    @Test
    fun aSignOutDuringAnInterruptedCleanUpSendsNoDeleteForever() {
        val session = SaveRunJournal.Epoch()
        val rows = journal(session)
        val writer = FakeWriter().apply { live += "node-x"; afterTrash = { session.end() } }
        val row = SaveRunRow("left", "ws", listOf("node-x"), emptyList(), 1L, "an-earlier-launch", account = "me")
        rows.put(row)
        assertEquals(SaveCleanup.LEFT, SaveRuns.cleanUp(row, writer, rows))
        assertEquals(listOf("trash"), writer.sent.toList())
        assertTrue(writer.purged.isEmpty())
    }

    /* A Keep that comes between a quiet look and its write is never undone: compared and written in one hold of the lock. */
    @Test
    fun aKeepBetweenAQuietLookAndItsWriteIsNeverUndone() {
        val rows = journal()
        val answered = SaveRunRow("answered", "ws", listOf("slow"), emptyList(), 1L, "an-earlier-launch", uncertain = mapOf("slow" to 1L), chosenDelete = true, account = "me")
        rows.put(answered)
        // The look finds the folder (filled since); the person's Keep lands on the journal's next access after it, between any
        // read and the write that would follow it.
        val writer = FakeWriter().apply { live += "slow"; items["slow"] = 2 }
        var armed = false
        rows.between = { if (armed) { armed = false; SaveRuns.keep(answered, writer, rows) } }
        writer.looking = { armed = true }
        SaveRuns.interrupted(rows, writer, now = 2L)
        SaveRuns.quietlySettled()
        rows.between = null
        // Only the Keep's mark is left: never offered, dropped at the next launch's look.
        assertEquals(listOf(true), rows.list().map { it.kept && it.done })
        assertTrue(SaveRuns.interrupted(rows, writer, now = 3L).isEmpty())
        assertTrue(rows.list().isEmpty())
    }

    /* Keep on one screen, then Delete from another screen's older read: nothing is trashed or purged, and it says kept. */
    @Test
    fun aDeleteFromAReadBeforeAKeepSendsNothingAndSaysKept() {
        val file = Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile()
        val epoch = SaveRunJournal.Epoch()
        val first = SaveRunJournal(file, epoch)
        val second = SaveRunJournal(file, epoch)
        val made = SaveRunRow("made", "ws", listOf("node-x"), listOf("up-x"), 1L, "an-earlier-launch", account = "me")
        first.put(made)
        val writer = FakeWriter().apply { live += "node-x"; open += "up-x" }
        val stale = SaveRuns.interrupted(second, writer).single()
        assertEquals(SaveKeep.KEPT, SaveRuns.keep(made, writer, first))
        assertEquals(SaveCleanup.KEPT, SaveRuns.cleanUp(stale, writer, second))
        assertEquals(emptyList<String>(), writer.sent.toList())
        assertTrue("node-x" in writer.live)
        // Asked again: still kept, nothing more sent.
        assertEquals(SaveKeep.KEPT, SaveRuns.keep(stale, writer, second))
        assertEquals(emptyList<String>(), writer.sent.toList())
    }

    /* Keep while another screen's Delete is under way waits for it, and never says kept of what went. */
    @Test
    fun aKeepWhileADeleteIsUnderWayWaitsAndNeverSaysKeptOfWhatWent() {
        val rows = journal()
        val made = SaveRunRow("made", "ws", listOf("node-x"), emptyList(), 1L, "an-earlier-launch", account = "me",
            made = mapOf("node-x" to madeWith(nothingMade(), MadeItem("node-x", "f", 1u, null))))
        rows.put(made)
        val trashing = CountDownLatch(1)
        val release = CountDownLatch(1)
        val writer = FakeWriter().apply { live += "node-x"; afterTrash = { trashing.countDown(); release.await(10, TimeUnit.SECONDS) } }
        val pool = Executors.newFixedThreadPool(2)
        try {
            val deleting = pool.submit<SaveCleanup> { SaveRuns.cleanUp(made, writer, rows) }
            assertTrue(trashing.await(10, TimeUnit.SECONDS))
            val keeping = pool.submit<SaveKeep> { SaveRuns.keep(made, writer, rows) }
            // Held behind the Delete's lock while its trash request is on its way.
            Thread.sleep(200)
            assertFalse(keeping.isDone)
            release.countDown()
            assertEquals(SaveCleanup.DELETED, deleting.get(10, TimeUnit.SECONDS))
            assertEquals(SaveKeep.GONE, keeping.get(10, TimeUnit.SECONDS))
            assertTrue(rows.list().isEmpty())
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    /* A replace that fails (the rename refused) leaves the old journal as it was, never deleted: its rows are still there. */
    @Test
    fun aRefusedReplaceLeavesTheOldJournalIntact() {
        val rows = journal()
        val kept = SaveRunRow("kept", "ws", listOf("node-1"), emptyList(), 1L, "an-earlier-launch", account = "me")
        rows.put(kept)
        rows.replace = { _, _ -> throw java.io.IOException("rename refused") }
        assertThrows(SaveUnrecorded::class.java) { rows.put(SaveRunRow("next", "ws", listOf("node-2"), emptyList(), 1L, "an-earlier-launch", account = "me")) }
        assertEquals(listOf(kept), SaveRunJournal(rows.file, SaveRunJournal.Epoch()).list())
        assertFalse(File(rows.file.parentFile, SaveRunJournal.STAGING).exists())
    }

    /* finish waits for a folder still being made: the row stays until its creation settles. */
    @Test
    fun finishWaitsForAFolderStillBeingMade() {
        val making = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.making = { making.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val pool = Executors.newSingleThreadExecutor()
        val folder = pool.submit<Opened> { run.folder("Out", own) }
        assertTrue(making.await(5, TimeUnit.SECONDS))
        assertThrows(RunBusy::class.java) { run.finish() }
        assertEquals(listOf("made-Out"), rows.list().single().nodeIds)
        go.countDown()
        folder.get(5, TimeUnit.SECONDS)
        run.finish()
        assertTrue(rows.list().isEmpty())
        pool.shutdown()
    }

    /* A key change's pause cut short (the thread interrupted) stops the run and removes what it made, as any failure does. */
    @Test
    fun aPauseCutShortStopsTheRunAndCleansUp() {
        val writer = FakeWriter()
        writer.answers.addLast { throw ApiError(409, "Finishing a key change…", "rotating") }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("fam")), emptyList(), rows, pause = { throw InterruptedException() })
        run.folder("Out", own)
        val stopped = assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own) }
        assertEquals(SaveRunStopped.Reason.FAILED, stopped.reason)
        assertTrue(Thread.interrupted())
        assertEquals(setOf("made-Out"), writer.purged)
        assertTrue(rows.list().isEmpty())
    }

    /* A listing that fails after a result landed stops the run and removes it: all or nothing. */
    @Test
    fun aListingThatFailsStopsTheRunAndRemovesWhatItMade() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        writer.namesFail = true
        assertEquals(SaveRunStopped.Reason.FAILED, assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "b", null, own, folder = opened("g")) }.reason)
        assertEquals(setOf("node-1"), writer.purged)
        assertTrue(rows.list().isEmpty())
        assertThrows(SaveRunStopped::class.java) { run.folder("Out", own) }
    }

    /* A clean-up that leaves a published file says what may remain, never "nothing was saved". */
    @Test
    fun aCleanUpThatLeavesAFileSaysWhatMayRemain() {
        val writer = FakeWriter()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        run.file(byteArrayOf(1), "a", null, own)
        writer.refuse += "node-1"
        val stopped = run.cancel()
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertEquals("Cancelled. Some of it may be left, here or in the Trash. Delete it if you don’t need it.", stopped.message)
    }

    /* The network went while a version's parts went up: its completion was never sent, so it isn't said to maybe be saved. */
    @Test
    fun aVersionWhoseCompletionWasNeverSentIsNotSaidToMaybeBeSaved() {
        val doc = opened("doc", parent = "f", version = "v1")
        val uploading = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.uploading = { uploading.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(doc), emptyList(), rows)
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<VersionSaved> { run.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
        assertTrue(uploading.await(5, TimeUnit.SECONDS))
        writer.offline = true
        val stopped = run.cancel()
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertEquals(0, stopped.uncertainVersions)
        assertEquals(SaveRuns.CANCELLED, stopped.message)
        assertEquals(listOf(listOf("up-1")), rows.list().map { it.uploadIds })
        go.countDown()
        runCatching { saving.get(5, TimeUnit.SECONDS) }
        pool.shutdown()
    }

    /*
     * A begin still on its way at the cancel: when it answers, the stopped run refuses it, so nothing is sent and the
     * reservation is aborted (never a file completed that no row names). Fails if a sealed run lets a late begin go on.
     */
    @Test
    fun aBeginAnsweredAfterTheRunStoppedIsAbortedNeverCompleted() {
        val beginning = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.beginning = { beginning.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<Opened> { run.file(byteArrayOf(1), "a", null, own) }
        assertTrue(beginning.await(5, TimeUnit.SECONDS))
        assertEquals(SaveCleanup.NOTHING, run.cancel().cleanup)
        go.countDown()
        runCatching { saving.get(5, TimeUnit.SECONDS) }
        assertTrue(writer.live.isEmpty())
        assertEquals(0, writer.partsSent)
        assertEquals(listOf("up-1"), writer.aborted)
        assertTrue(rows.list().isEmpty())
        pool.shutdown()
    }

    /* A completion about to go out after the run stopped is refused: the upload is aborted, nothing lands. */
    @Test
    fun aCompletionAfterTheRunStoppedIsNeverSent() {
        val doc = opened("doc", parent = "f", version = "v1")
        val uploading = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.uploading = { uploading.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val run = SaveRun.start(writer, listOf(doc), emptyList(), journal())
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<VersionSaved> { run.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
        assertTrue(uploading.await(5, TimeUnit.SECONDS))
        assertEquals(SaveRuns.CANCELLED, run.cancel().message)
        go.countDown()
        runCatching { saving.get(5, TimeUnit.SECONDS) }
        assertTrue(writer.finished.isEmpty())
        pool.shutdown()
    }

    /* A finish whose record the disk won't update says so, takes nothing more, and can be asked again; Keep the same. */
    @Test
    fun aFinishWhoseRecordWontUpdateSaysSoAndCanBeAskedAgain() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        rows.fault = { throw java.io.IOException("full") }
        assertThrows(SaveRecordNotUpdated::class.java) { run.finish() }
        assertThrows(SaveRunRefusal::class.java) { run.file(byteArrayOf(1), "b", null, own) }
        rows.fault = null
        run.finish()
        assertTrue(rows.list().isEmpty())
        val other = SaveRunRow("other", "ws", emptyList(), emptyList(), 1L, "an-earlier-launch", account = "me")
        rows.put(other)
        rows.fault = { throw java.io.IOException("full") }
        assertThrows(SaveRecordNotUpdated::class.java) { SaveRuns.keep(other, writer, rows) }
        rows.fault = null
        assertEquals(listOf("other"), rows.list().map { it.id })
    }

    /* What a stop says comes from what was sent: a sign-out after a completion, a cancel after finish, a denied abort, a reason. */
    @Test
    fun whatAStopSaysComesFromWhatWasSent() {
        val landing = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.landing = { landing.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val session = SaveRunJournal.Epoch()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal(session))
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<Opened> { run.file(byteArrayOf(1), "a", null, own) }
        assertTrue(landing.await(5, TimeUnit.SECONDS))
        SaveRuns.abandonAll(session)
        go.countDown()
        val thrown = runCatching { saving.get(5, TimeUnit.SECONDS) }.exceptionOrNull()?.cause as SaveRunStopped
        assertEquals("You signed out before this was saved. Some of what was made may still be there.", thrown.message)

        val done = SaveRun.start(FakeWriter(), listOf(opened("f")), emptyList(), journal())
        done.file(byteArrayOf(1), "a", null, own)
        done.finish()
        assertEquals(SaveRuns.ALREADY_SAVED, done.cancel().message)

        val doc = opened("doc", parent = "f", version = "v1")
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val denied = FakeWriter().apply { this.landing = { held.countDown(); release.await(5, TimeUnit.SECONDS) } }
        val versions = SaveRun.start(denied, listOf(doc), emptyList(), journal())
        val saved = pool.submit<VersionSaved> { versions.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
        assertTrue(held.await(5, TimeUnit.SECONDS))
        denied.denied = true
        assertEquals(1, versions.cancel().uncertainVersions)
        release.countDown()
        runCatching { saved.get(5, TimeUnit.SECONDS) }

        val listing = FakeWriter().apply { namesFail = true }
        val failing = SaveRun.start(listing, listOf(opened("f")), emptyList(), journal())
        val stopped = assertThrows(SaveRunStopped::class.java) { failing.file(byteArrayOf(1), "a", null, own) }
        assertEquals("${SaveRuns.sentence(Unreachable().message ?: "")} Nothing was saved.", stopped.message)
        pool.shutdown()
    }

    /* A cancel that overtakes a folder's creation waits for its answer: a folder made after the clean-up looked is still removed. */
    @Test
    fun aCancelThatOvertakesAFoldersCreationWaitsForIt() {
        val making = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply {
            loseAnswer = true
            this.making = { making.countDown(); go.await(5, TimeUnit.SECONDS) }
        }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val pool = Executors.newFixedThreadPool(2)
        val folder = pool.submit<Opened> { run.folder("Out", own) }
        assertTrue(making.await(5, TimeUnit.SECONDS))
        val cancel = pool.submit<SaveRunStopped> { run.cancel() }
        Thread.sleep(50)
        go.countDown()
        assertEquals(SaveCleanup.DELETED, cancel.get(5, TimeUnit.SECONDS).cleanup)
        runCatching { folder.get(5, TimeUnit.SECONDS) }
        assertEquals(setOf("made-Out"), writer.purged)
        assertTrue(rows.list().isEmpty())
        pool.shutdown()
    }

    /* A stop interrupted while it waits for a folder's creation: its outcome is settled, the interrupt kept, the row left for later. */
    @Test
    fun aStopInterruptedWhileItWaitsSettlesItsOutcomeAndLaterCallsReturn() {
        val making = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        writer.making = { making.countDown(); go.await(5, TimeUnit.SECONDS) }
        val pool = Executors.newFixedThreadPool(3)
        try {
            val folder = pool.submit<Opened> { run.folder("Out", own) }
            assertTrue(making.await(5, TimeUnit.SECONDS))
            var stopped: SaveRunStopped? = null
            var stillInterrupted = false
            val stopper = Thread {
                stopped = run.cancel()
                stillInterrupted = Thread.currentThread().isInterrupted
            }
            stopper.start()
            Thread.sleep(100)
            stopper.interrupt()
            stopper.join(5_000)
            assertFalse(stopper.isAlive)
            assertTrue(stillInterrupted)
            assertEquals(SaveCleanup.LEFT, stopped?.cleanup)
            assertTrue(stopped?.message.orEmpty(), stopped?.message.orEmpty().contains(SaveRuns.MAY_BE_LEFT))
            // Later calls return the settled outcome instead of waiting on it.
            val later = pool.submit<SaveRunStopped> { run.cancel() }
            assertEquals(stopped, later.get(5, TimeUnit.SECONDS))
            val finishing = pool.submit<Unit> { run.finish() }
            val thrown = runCatching { finishing.get(5, TimeUnit.SECONDS) }.exceptionOrNull()
            assertTrue(thrown.toString(), thrown?.cause is SaveRunStopped)
            // Nothing was removed: the row still names what was made, for the next launch.
            assertTrue(writer.purged.isEmpty())
            assertEquals(listOf("node-1"), rows.list().single().nodeIds.take(1))
            go.countDown()
            runCatching { folder.get(5, TimeUnit.SECONDS) }
        } finally {
            go.countDown()
            pool.shutdownNow()
        }
    }

    /* A stop interrupted in an abort's pause: the interrupt is kept, the outcome settled, nothing removed, the row left for later. */
    @Test
    fun aStopInterruptedInAnAbortsPauseSettlesItsOutcomeAndRemovesNothing() {
        val uploading = CountDownLatch(1)
        val go = CountDownLatch(1)
        val pausing = CountDownLatch(1)
        val writer = FakeWriter().apply { this.uploading = { uploading.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val saving = pool.submit<Opened> { run.file(byteArrayOf(1), "a", null, own) }
            assertTrue(uploading.await(5, TimeUnit.SECONDS))
            writer.abortPause = { pausing.countDown(); Thread.sleep(10_000) }
            var stopped: SaveRunStopped? = null
            var stillInterrupted = false
            val stopper = Thread {
                stopped = run.cancel()
                stillInterrupted = Thread.currentThread().isInterrupted
            }
            stopper.start()
            assertTrue(pausing.await(5, TimeUnit.SECONDS))
            stopper.interrupt()
            stopper.join(5_000)
            assertFalse(stopper.isAlive)
            assertTrue(stillInterrupted)
            assertEquals(SaveCleanup.LEFT, stopped?.cleanup)
            // Its new file's completion never went out: nothing may be there to promise a prompt for.
            assertEquals(SaveRuns.words(SaveRunStopped.Reason.CANCELLED, false, null, 0, 0, null), stopped?.message)
            writer.abortPause = null
            assertEquals(stopped, pool.submit<SaveRunStopped> { run.cancel() }.get(5, TimeUnit.SECONDS))
            assertTrue(writer.sent.none { it == "trash" || it == "purge" })
            assertEquals(listOf("up-1"), rows.list().single().uploadIds)
            go.countDown()
            runCatching { saving.get(5, TimeUnit.SECONDS) }
        } finally {
            go.countDown()
            pool.shutdownNow()
        }
    }

    /*
     * A stop cut short while a version's completion had gone out says that version may have been saved, and tells
     * nobody to delete what it made: nothing new was.
     */
    @Test
    fun aStopCutShortAfterAVersionsCompletionSaysItMayHaveLandedAndNamesNothingToDelete() {
        val landing = CountDownLatch(1)
        val go = CountDownLatch(1)
        val pausing = CountDownLatch(1)
        val writer = FakeWriter().apply { this.landing = { landing.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val doc = opened("doc", "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc), emptyList(), journal())
        val pool = Executors.newFixedThreadPool(2)
        try {
            val saving = pool.submit<VersionSaved> { run.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
            assertTrue(landing.await(5, TimeUnit.SECONDS))
            writer.abortPause = { pausing.countDown(); Thread.sleep(10_000) }
            var stopped: SaveRunStopped? = null
            val stopper = Thread { stopped = run.cancel() }
            stopper.start()
            assertTrue(pausing.await(5, TimeUnit.SECONDS))
            stopper.interrupt()
            stopper.join(5_000)
            assertEquals(1, stopped?.uncertainVersions)
            assertFalse(stopped?.message.orEmpty(), stopped?.message.orEmpty().contains(SaveRuns.MAY_BE_LEFT))
            assertTrue(stopped?.message.orEmpty(), stopped?.message.orEmpty().contains("may have been saved"))
            writer.abortPause = null
            go.countDown()
            runCatching { saving.get(5, TimeUnit.SECONDS) }
        } finally {
            go.countDown()
            pool.shutdownNow()
        }
    }

    /* The abort helper never swallows an interrupt; any other failure is an unknown answer. */
    @Test
    fun anAbortCutShortByAnInterruptIsThrownAndAnyOtherFailureIsUnknown() {
        val writer = FakeWriter().apply { abortPause = { throw InterruptedException() } }
        assertThrows(InterruptedException::class.java) { SaveRuns.abort(writer, "up-x", "ws") }
        writer.abortPause = { throw IllegalStateException("no answer") }
        assertEquals(SaveAbortFate.UNKNOWN, SaveRuns.abort(writer, "up-x", "ws"))
        writer.abortPause = { throw InterruptedException() }
        // A trash cut short by an interrupt is thrown on too, never taken for "left".
        val trashing = FakeWriter().apply { live += "node-x"; afterTrash = { throw InterruptedException() } }
        assertThrows(InterruptedException::class.java) { SaveRuns.discard(listOf("node-x"), "ws", trashing, stillOn = { true }, made = emptyMap()) }
        // Through a clean-up too: the interrupt reaches its caller.
        assertThrows(InterruptedException::class.java) {
            SaveRuns.clean(SaveRunRow("r", "ws", emptyList(), listOf("up-x"), 1L, "l", account = "me"), writer, journal(), emptySet(), null, null, stillOn = { true })
        }
    }

    /*
     * Signed out before the clean-up asks anything: a version whose completion was sent and whose abort answered "not found"
     * may have landed (a share that ended answers 404 too), so it is said to maybe be saved; one the abort released is not.
     */
    @Test
    fun aSignOutCountsAVersionWhoseSentCompletionAbortedAsNotFoundAsMaybeSaved() {
        val writer = FakeWriter()
        val row = SaveRunRow("r", "ws", emptyList(), listOf("up-gone", "up-aborted"), 1L, "l", account = "me")
        val both = setOf("up-gone", "up-aborted")
        val asked = mapOf("up-gone" to SaveAbortFate.GONE, "up-aborted" to SaveAbortFate.ABORTED)
        val cleaned = SaveRuns.clean(row, writer, journal(), both, both, emptySet(), asked, stillOn = { false })
        assertEquals(SaveCleanup.LEFT, cleaned.cleanup)
        assertEquals(1, cleaned.uncertain)
        assertTrue(writer.sent.isEmpty())
    }

    /* A journal file it can't read is never written over: the other runs' rows in it stay, and every write is refused. */
    @Test
    fun anUnreadableJournalIsNeverWrittenOver() {
        val file = Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile()
        val rows = SaveRunJournal(file, SaveRunJournal.Epoch())
        val other = SaveRunRow("other", "ws", listOf("node-x"), emptyList(), 1L, "an-earlier-launch", account = "me")
        rows.put(other)
        // Cut short (a write torn by something outside this app), or unreadable: not "no rows".
        val torn = file.readText().dropLast(5)
        file.writeText(torn)
        assertThrows(SaveJournalUnreadable::class.java) { rows.list() }
        assertThrows(SaveUnrecorded::class.java) { rows.put(SaveRunRow("next", "ws", listOf("node-y"), emptyList(), 1L, "l", account = "me")) }
        assertFalse(rows.retire(other))
        assertFalse(rows.swap(other, null))
        rows.dropDone("me")
        assertEquals(torn, file.readText())
        // A run refuses to start rather than publish what no row names.
        assertThrows(SaveRunStopped::class.java) { SaveRun.start(FakeWriter(), listOf(opened("f")), emptyList(), rows) }
        assertEquals(torn, file.readText())
        // Only a journal that isn't there is empty.
        file.delete()
        assertEquals(emptyList<SaveRunRow>(), rows.list())
    }

    /* A raw failure's own text (a path, a parser's words) is never what a stopped run says; the server's and the app's words are. */
    @Test
    fun aRawFailureIsNeverSaidInItsOwnWords() {
        val writer = FakeWriter()
        writer.folderAnswers.addLast { throw IllegalStateException("/data/user/0/com.hushos.app/files/save-runs.json: open failed: EACCES") }
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        val stopped = assertThrows(SaveRunStopped::class.java) { run.folder("Out", own) }
        assertFalse(stopped.message.orEmpty().contains("/data"))
        assertEquals(SaveRuns.words(SaveRunStopped.Reason.FAILED, false, null, 0), stopped.message)
        // The server's own sentence is still said.
        assertEquals("Not allowed here.", SaveRuns.reason(ApiError(403, "Not allowed here.")))
        assertEquals(null, SaveRuns.reason(java.io.IOException("/data/x: ENOSPC")))
        // One that says itself that nothing was saved says it once, and not beside a version that was.
        val said = SaveRuns.reason(SaveUnchecked())
        assertEquals("Nothing was saved. Check your connection and try again.", SaveRuns.words(SaveRunStopped.Reason.FAILED, false, said, 0))
        assertEquals("This couldn’t be saved. Check your connection and try again. The new version saved before that was kept. Nothing else was saved.",
            SaveRuns.words(SaveRunStopped.Reason.FAILED, false, said, 1))
    }

    /* An upload begun in another workspace than the run's is never recorded, and the run stops. */
    @Test
    fun anUploadBegunInAnotherWorkspaceIsNeverRecorded() {
        val writer = FakeWriter().apply { beginWorkspace = "ws-elsewhere" }
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val stopped = assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own) }
        assertEquals(SaveRunStopped.Reason.FAILED, stopped.reason)
        assertTrue(rows.list().none { "node-1" in it.nodeIds })
        assertTrue(writer.purged.isEmpty())
    }

    /* A key change's re-listing that names another folder than the run's never becomes where results are saved. */
    @Test
    fun aReListingNamingAnotherFolderNeverBecomesTheDestination() {
        val writer = FakeWriter().apply { refreshedAs = opened("elsewhere") }
        writer.answers.addLast { throw ApiError(409, "Finishing a key change…", "rotating") }
        val run = SaveRun.start(writer, listOf(opened("fam")), emptyList(), journal(), pause = {})
        val stopped = assertThrows(SaveRunStopped::class.java) { run.file(byteArrayOf(1), "a", null, own) }
        assertTrue(stopped.message.orEmpty(), stopped.message.orEmpty().contains(SaveRuns.DESTINATION_CHANGED))
        assertEquals(1, writer.uploads.size)
    }

    /* A pause that kept only a version's reservation keeps the row but never says what was made is still there. */
    @Test
    fun aPauseThatKeptOnlyAVersionsReservationSaysNothingRemains() {
        val uploading = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.uploading = { uploading.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val rows = journal()
        val doc = opened("doc", "f", version = "v1")
        val run = SaveRun.start(writer, listOf(doc), emptyList(), rows)
        val pool = Executors.newSingleThreadExecutor()
        try {
            val saving = pool.submit<VersionSaved> { run.version(byteArrayOf(1), doc, opened("f"), "v1", own) }
            assertTrue(uploading.await(5, TimeUnit.SECONDS))
            writer.held = true
            val stopped = run.cancel()
            assertEquals(SaveCleanup.LEFT, stopped.cleanup)
            assertFalse(stopped.message.orEmpty(), stopped.message.orEmpty().contains(SaveRuns.HELD_REMAINS))
            assertTrue(rows.list().single().uploadIds.isNotEmpty())
            go.countDown()
            runCatching { saving.get(5, TimeUnit.SECONDS) }
        } finally {
            go.countDown()
            pool.shutdownNow()
        }
    }

    /* A result asked into another Drive than the run's is refused before anything is listed, minted or sent. */
    @Test
    fun aResultIntoAnotherDriveThanTheRunsIsRefusedBeforeAnythingIsSent() {
        val writer = FakeWriter()
        val rows = journal()
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        val elsewhere = opened("b", workspace = "ws-other")
        assertEquals(SaveRuns.OUTSIDE_RUN, assertThrows(SaveRunRefusal::class.java) { run.file(byteArrayOf(1), "a", null, own, folder = elsewhere) }.message)
        assertEquals(SaveRuns.OUTSIDE_RUN, assertThrows(SaveRunRefusal::class.java) { run.folder("Out", own, elsewhere) }.message)
        assertEquals(SaveRuns.OUTSIDE_RUN, assertThrows(SaveRunRefusal::class.java) {
            run.version(byteArrayOf(1), opened("doc", "b", version = "v1", workspace = "ws-other"), elsewhere, "v1", own)
        }.message)
        assertTrue(writer.uploads.isEmpty())
        assertTrue(writer.folderEpochs.isEmpty())
        assertEquals(emptyList<String>(), rows.list().single().nodeIds)
        // The run itself goes on.
        run.file(byteArrayOf(1), "b", null, own)
        assertEquals(1, writer.uploads.size)
        run.cancel()
    }

    /* A sign-out while a stop waits for a folder's creation: nothing more is asked of the server, and it says what may stay. */
    @Test
    fun aSignOutWhileAStopWaitsSendsNothingMoreAndSaysWhatMayStay() {
        val making = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter()
        val session = SaveRunJournal.Epoch()
        val rows = journal(session)
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), rows)
        run.file(byteArrayOf(1), "a", null, own)
        writer.making = { making.countDown(); go.await(5, TimeUnit.SECONDS) }
        val pool = Executors.newFixedThreadPool(2)
        try {
            val folder = pool.submit<Opened> { run.folder("Out", own) }
            assertTrue(making.await(5, TimeUnit.SECONDS))
            val cancel = pool.submit<SaveRunStopped> { run.cancel() }
            Thread.sleep(50)
            // Signed out while the stop waits for the creation to settle.
            session.end()
            go.countDown()
            val stopped = cancel.get(5, TimeUnit.SECONDS)
            runCatching { folder.get(5, TimeUnit.SECONDS) }
            assertEquals(emptyList<String>(), writer.sent.filter { it == "trash" || it == "purge" })
            assertTrue(writer.purged.isEmpty())
            assertEquals(SaveCleanup.LEFT, stopped.cleanup)
            assertTrue(stopped.message, stopped.message.orEmpty().contains(SaveRuns.MAY_REMAIN))
        } finally {
            go.countDown()
            pool.shutdownNow()
        }
    }

    /* An offline clean-up of a file whose completion was never sent doesn't say it may still be there. */
    @Test
    fun anOfflineCleanUpOfAFileNeverCompletedSaysNothingRemains() {
        val uploading = CountDownLatch(1)
        val go = CountDownLatch(1)
        val writer = FakeWriter().apply { this.uploading = { uploading.countDown(); go.await(5, TimeUnit.SECONDS) } }
        val run = SaveRun.start(writer, listOf(opened("f")), emptyList(), journal())
        val pool = Executors.newSingleThreadExecutor()
        val saving = pool.submit<Opened> { run.file(byteArrayOf(1), "a", null, own) }
        assertTrue(uploading.await(5, TimeUnit.SECONDS))
        writer.offline = true
        val stopped = run.cancel()
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertEquals(SaveRuns.CANCELLED, stopped.message)
        go.countDown()
        runCatching { saving.get(5, TimeUnit.SECONDS) }
        pool.shutdown()
    }

    /* A sign-out while a run starts: abandonAll can't reach it yet, so it never starts and writes no row. */
    @Test
    fun aSignOutWhileARunStartsLeavesNoRunAndNoRow() {
        val session = SaveRunJournal.Epoch()
        val rows = journal(session)
        val writer = FakeWriter().apply { roomHook = { session.end() } }
        assertEquals(SaveRunStopped.Reason.SIGNED_OUT, assertThrows(SaveRunStopped::class.java) { SaveRun.start(writer, listOf(opened("f")), emptyList(), rows) }.reason)
        assertTrue(rows.list().isEmpty())
    }

    /* A refresh after a key-change pause: one the change still holds up waits again; any other failure stops the run. */
    @Test
    fun aRefreshTheKeyChangeHoldsUpWaitsAndAnyOtherFailureStopsTheRun() {
        val writer = FakeWriter().apply {
            answers.add { throw ApiError(409, "Finishing a key change…", "rotating") }
            // The ledger hasn't learned the new keys yet: the open through it says so (FamilyUploads.waits).
            refreshAnswers.add { throw FamilyFailure("This item was wrapped under an older folder key.") }
        }
        var pauses = 0
        val run = SaveRun.start(writer, listOf(opened("fam")), emptyList(), journal(), pause = { pauses++ })
        run.file(byteArrayOf(1), "a", null, own)
        assertEquals(2, writer.refreshes)
        assertEquals(2, pauses)

        val broken = FakeWriter().apply {
            answers.add { throw ApiError(409, "Finishing a key change…", "rotating") }
            refreshAnswers.add { throw ApiError(500, "Something went wrong.") }
        }
        val rows = journal()
        val failing = SaveRun.start(broken, listOf(opened("fam")), emptyList(), rows, pause = {})
        assertEquals(SaveRunStopped.Reason.FAILED, assertThrows(SaveRunStopped::class.java) { failing.file(byteArrayOf(1), "a", null, own) }.reason)
        // Stopped, not left open: its row went with the clean-up, and later work is refused.
        assertTrue(rows.list().isEmpty())
        assertThrows(SaveRunStopped::class.java) { failing.file(byteArrayOf(1), "b", null, own) }

        val folderBroken = FakeWriter().apply {
            folderAnswers.add { throw ApiError(409, "Finishing a key change…", "rotating") }
            refreshAnswers.add { throw ApiError(500, "Something went wrong.") }
        }
        val folders = SaveRun.start(folderBroken, listOf(opened("fam")), emptyList(), journal(), pause = {})
        assertThrows(SaveRunStopped::class.java) { folders.folder("Archive", own) }
        assertThrows(SaveRunStopped::class.java) { folders.file(byteArrayOf(1), "b", null, own) }
    }

    /* Real statements: a result of a verified source and one nobody could check is re-sealed (never refused, never vouched for). */
    @Test
    fun aResultWithAnUncheckedSourceIsResealedNotRefused() {
        val prior = SaveRuns.signing(SaveSources.From(listOf(SaveSource.OfFile(Integrity.VERIFIED, Integrity.VERIFIED, fromLink = false, sent = emptyMap()), SaveSource.OfFile(Integrity.VERIFIED, Integrity.UNCHECKED, fromLink = false, sent = emptyMap()))))!!
        assertEquals(Integrity.RESEALED, prior.version)
        val seed = randomBytes(32u)
        val statement = VersionStatement("600e9d40-c3b4-49bd-8e63-9bd7b3f63dbc", "dc94437c-d237-4f94-bef8-9caeb51bea5e", "9fdf27a0-d662-4744-b7a4-9a5ae9d7ee1d", "471517d1-c35e-4f99-83b9-067be718ecb1", 3u)
        val envelope = randomBytes(84u)
        val signature = copyVersionSignature(seed, statement, envelope, prior)
        assertEquals(Integrity.RESEALED, versionIntegrity(TrustedKeys(signingPublicKey(seed), emptyList()), statement, envelope, signature))
    }
}

/* The vault's own upload from memory, against the fake Drive. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SaveResultTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private lateinit var context: Context

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("save-result-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        vault.listChildren(server.root)
    }

    /*
     * The client never sends a write again by itself (DriveApi.sentOnce): a write whose answer is lost is Unreachable.
     * Only writes safe to repeat are sent once more, by the app, on a fresh connection: a folder creation (by its minted
     * id), an abort, a trash batch.
     */
    @Test
    fun aWriteWhoseAnswerIsLostIsSentOnceAndOnlyASafeOneOnceMore() {
        server.dropReply = { method, path -> method == "POST" && (path.endsWith("/epochs") || path == "drive/folders" || path.endsWith("/trash-batch")) }
        assertThrows(Unreachable::class.java) { vault.api.allocateEpoch(vault.workspaceId) }
        assertEquals(1, server.requests.count { it.endsWith("/epochs") })
        assertThrows(Unreachable::class.java) { vault.api.trashBatch(vault.workspaceId, listOf(server.root)) }
        assertEquals(2, server.requests.count { it.endsWith("/trash-batch") })
        server.dropReply = null
    }

    /*
     * A folder creation whose answer is lost, sent once more and refused for anything but its own id (here a 429): the
     * first send may still be made, so it stays unanswered, and a run keeps the folder uncertain in its row.
     */
    @Test
    fun aFolderCreationWhoseRetryIsRefusedStaysUnanswered() {
        var dropped = false
        server.dropReply = { method, path -> (method == "POST" && path == "drive/folders" && !dropped).also { if (it) dropped = true } }
        var sends = 0
        // The first send is cut while the server is still at it (not made yet); the second is refused 429.
        server.extraRoutes = { method, segments, _, body ->
            when {
                method == "POST" && segments == listOf("drive", "folders") ->
                    if (++sends == 1) 200 to JSONObject() else 429 to JSONObject().put("message", "Slow down.")
                // The clean-up's look: not there (yet).
                method == "POST" && segments.lastOrNull() == "trash-batch" -> {
                    val ids = body.getJSONArray("nodeIds")
                    200 to JSONObject().put("results", org.json.JSONArray((0 until ids.length()).map { i ->
                        JSONObject().put("id", ids.getString(i)).put("status", "refused").put("reason", "not-found")
                    }))
                }
                else -> null
            }
        }
        val file = Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile()
        val rows = SaveRunJournal(file, SaveRunJournal.Epoch())
        val root = vault.resolve(server.root)
        val run = SaveRun.start(VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }, listOf(root), emptyList(), rows, pause = {})
        val stopped = assertThrows(SaveRunStopped::class.java) { run.folder("Out", SaveSources.OwnWriting) }
        assertEquals(2, sends)
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        val row = rows.list().single()
        assertEquals(1, row.nodeIds.size)
        assertEquals(row.nodeIds.toSet(), row.uncertain.keys)
        server.dropReply = null
        server.extraRoutes = null
    }

    /*
     * A folder creation whose answer is lost and whose second send names nothing (a sign-out's 401; its own id taken, but the
     * listing refused or not naming it) stays unanswered: the first send may still be made, never settled as not made.
     */
    @Test
    fun aFolderCreationsRetryThatNamesNothingLeavesTheFirstSendUnanswered() {
        val conflict = 409 to JSONObject().put("code", "conflict").put("message", "Taken.")
        val cases = listOf(
            (401 to JSONObject().put("message", "Sign in.")) to null,
            conflict to (403 to JSONObject().put("code", "forbidden").put("message", "No.")),
            conflict to (200 to null),
        )
        for ((second, listing) in cases) {
            var dropped = false
            server.dropReply = { method, path -> (method == "POST" && path == "drive/folders" && !dropped).also { if (it) dropped = true } }
            var sends = 0
            server.extraRoutes = { method, segments, _, _ ->
                when {
                    method == "POST" && segments == listOf("drive", "folders") -> if (++sends == 1) 200 to JSONObject() else second
                    method == "GET" && segments.lastOrNull() == "children" && listing?.second != null -> listing.first to listing.second!!
                    else -> null
                }
            }
            val folder = JSONObject().put("id", "minted-folder").put("parentId", server.root)
            assertThrows(Unreachable::class.java) { vault.api.createFolder(vault.workspaceId, folder) }
            assertEquals(2, sends)
        }
        server.dropReply = null
        server.extraRoutes = null
    }

    /*
     * A folder this device created is filed as it sent it: the reply's parent, key epochs and envelopes are ignored (only the
     * server's own fields, such as its change number, are taken), and a reply naming another folder is no answer.
     */
    @Test
    fun aCreatedFolderIsFiledAsItWasSentNeverAsTheReplyDescribesIt() {
        fun reply(folder: JSONObject, id: String = folder.getString("id")) = JSONObject().put("nodes", org.json.JSONArray().put(
            JSONObject().put("id", id).put("workspaceId", vault.workspaceId).put("parentId", "someone-elses-folder").put("kind", "folder")
                .put("keyEpoch", 99).put("parentKeyEpoch", 42).put("keyEnvelope", "theirs").put("metadataVersion", 1)
                .put("metadataEnvelope", "theirs-too").put("currentVersion", JSONObject.NULL).put("trashedAt", JSONObject.NULL)
                .put("createdAt", "2026-11-18T00:00:00Z").put("updatedAt", "2026-11-18T00:00:00Z").put("changeSeq", 7)))
        var sent: JSONObject? = null
        server.extraRoutes = { method, segments, _, body ->
            if (method == "POST" && segments == listOf("drive", "folders")) {
                sent = body.getJSONArray("folders").getJSONObject(0)
                200 to reply(sent!!)
            } else null
        }
        val made = vault.createFolder(server.root, "Out")
        val asSent = sent!!
        assertEquals(server.root, made.node.parentId)
        assertEquals(asSent.getLong("keyEpoch").toULong(), made.node.keyEpoch)
        assertEquals(asSent.getLong("parentKeyEpoch").toULong(), made.node.parentKeyEpoch)
        assertEquals(asSent.getString("keyEnvelope"), made.node.keyEnvelope)
        assertEquals(asSent.getString("metadataEnvelope"), made.node.metadataEnvelope)
        assertEquals("Out", made.name)
        // The server's own field is taken.
        assertEquals(7, made.node.changeSeq)
        // The row this device keeps says the same, its stored JSON included.
        val held = vault.nodes.row(vault.workspaceId, made.id)!!
        assertEquals(server.root, held.node.parentId)
        assertEquals(asSent.getString("keyEnvelope"), JSONObject(held.node.rawJson).getString("keyEnvelope"))
        // A reply naming another folder is no answer.
        server.extraRoutes = { method, segments, _, body ->
            if (method == "POST" && segments == listOf("drive", "folders")) 200 to reply(body.getJSONArray("folders").getJSONObject(0), "another-folder")
            else null
        }
        assertThrows(ApiError::class.java) { vault.createFolder(server.root, "Again") }
        assertEquals(null, vault.nodes.row(vault.workspaceId, "another-folder"))
        server.extraRoutes = null
    }

    /* On a server without the batch route, a clean-up's trash goes one request an item, the session asked before each. */
    @Test
    fun aCleanUpOnAServerWithoutTheBatchRouteTrashesOneItemAtATime() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val other = server.file(server.root, "other.txt", "second".toByteArray())
        vault.listChildren(server.root)
        server.extraRoutes = { method, segments, _, _ ->
            when {
                method == "POST" && segments.lastOrNull() == "trash-batch" -> 501 to JSONObject().put("code", "unsupported").put("message", "Not here.")
                method == "POST" && segments.lastOrNull() == "trash" && segments.getOrNull(2)?.startsWith("nope") == true ->
                    404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                else -> null
            }
        }
        val epoch = SaveRunJournal.Epoch()
        val writer = VaultSaveWriter(vault, epoch) { throw IllegalStateException("not asked") }
        // Every item not found, one by one: not made yet or out of reach, and nothing tells which. Uncertain (refused, the row
        // kept), never lost access and never gone.
        assertEquals(setOf(SaveItemFate.REFUSED), writer.trash(listOf("nope-1", "nope-2"), vault.workspaceId) { _, _ -> }.values.toSet())
        val fates = writer.trash(listOf(id), vault.workspaceId) { _, _ -> }
        assertEquals(SaveItemFate.DONE, fates[id])
        val batches = server.requests.count { it.endsWith("/trash-batch") }
        assertEquals(2, batches)
        assertEquals(1, server.requests.count { it.endsWith("/nodes/$id/trash") })
        // Signed out: nothing more is sent, one item or another.
        epoch.end()
        assertEquals(SaveItemFate.REFUSED, writer.trash(listOf(other), vault.workspaceId) { _, _ -> }[other])
        assertTrue(server.requests.none { it.endsWith("/nodes/$other/trash") })
        server.extraRoutes = null
    }

    /*
     * Whether a clean-up may delete forever: true for the own Drive; not known (null, the row kept) for a workspace that is
     * neither the own nor a family this device knows nor a share the server lists; never false before that is confirmed.
     */
    @Test
    fun mayDeleteForeverIsUnknownUntilConfirmed() {
        val writer = VaultSaveWriter(vault) { throw IllegalStateException("not asked") }
        assertEquals(true, writer.mayPurge(vault.workspaceId))
        assertEquals(null, writer.mayPurge("0b6c0f4e-0000-4000-8000-00000000beef"))
        // No answer about shares: not known either, never false.
        server.extraRoutes = { method, segments, _, _ -> if (method == "GET" && segments.lastOrNull() == "shares") 503 to JSONObject() else null }
        assertEquals(null, writer.mayPurge("0b6c0f4e-0000-4000-8000-00000000beef"))
        server.extraRoutes = null
    }

    /* An abort answered 401 (an expired session) says nothing of the upload: no answer, its id kept. */
    @Test
    fun anAbortAnswered401IsNoAnswer() {
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.lastOrNull() == "abort") 401 to JSONObject().put("message", "Sign in.") else null
        }
        assertEquals(SaveAbortFate.UNKNOWN, vault.api.abortUploadFate("up-x", vault.workspaceId))
        server.extraRoutes = null
    }

    /* A run that stops while its completion is being sent again (the first answer lost) sends it no more, and aborts nothing blind. */
    @Test
    fun aRunThatStopsWhileACompletionIsRetriedSendsItNoMore() {
        val before = Resumable.pause
        Resumable.pause = {}
        try {
            // Every completion's answer lost: it is asked again after a pause.
            server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
            var asked = 0
            val thrown = runCatching {
                vault.uploadResult("tool output".toByteArray(), "out.txt", "text/plain", server.root, null, null, copy = null,
                    onCompleting = { if (asked++ > 0) throw IllegalStateException("This save run is stopping.") })
            }.exceptionOrNull()
            assertTrue(thrown.toString(), thrown is IllegalStateException)
            assertEquals(2, asked)
            assertEquals(1, server.requests.count { it.endsWith("/complete") })
            // The first send may have landed: never aborted blind.
            assertTrue(server.requests.none { it.endsWith("/abort") })
        } finally {
            Resumable.pause = before
            server.dropReply = null
        }
    }

    /* The vault's writer refuses a destination it holds under another workspace than the one asked, before anything is sent. */
    @Test
    fun aDestinationNotHeldUnderItsOwnWorkspaceIsRefusedBeforeAnythingIsSent() {
        vault.listChildren(server.root)
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        val sent = server.requests.size
        // The own root's id, named as another workspace's row.
        val real = vault.resolve(server.root)
        val shared = Opened(real.node.copy(workspaceId = "0b6c0f4e-0000-4000-8000-00000000beef"), real.metadata)
        assertThrows(FamilyFailure::class.java) { writer.makeFolder(shared, "Out", null) {} }
        assertThrows(FamilyFailure::class.java) {
            writer.uploadResult(byteArrayOf(1), "a", null, shared, null, null, null, emptyMap(), null, onBegun = {}, onCompleting = {})
        }
        assertEquals(sent, server.requests.size)
    }

    /*
     * A run's folder is made under the very row its destination was checked as, never one its id looks up again: the own
     * Drive's folder of the same id is not that row, so nothing is minted, wrapped or sent.
     */
    @Test
    fun aFolderIsMadeUnderTheRowCheckedNeverOneItsIdLooksUpAgain() {
        vault.listChildren(server.root)
        val sent = server.requests.size
        val real = vault.resolve(server.root)
        val shared = Opened(real.node.copy(workspaceId = "0b6c0f4e-0000-4000-8000-00000000beef"), real.metadata)
        var minted = 0
        assertThrows(FamilyFailure::class.java) { vault.createFolder(shared, "Out", null) { minted++ } }
        assertEquals(sent, server.requests.size)
        assertEquals(0, minted)
        // The row held as it was checked is the one written under.
        val made = vault.createFolder(real, "In", null) { minted++ }
        assertEquals(server.root, made.node.parentId)
        assertEquals(1, minted)
    }

    /* A run's new file is begun under the very row its destination was checked as, never one its id looks up again. */
    @Test
    fun aNewFileIsBegunUnderTheRowCheckedNeverOneItsIdLooksUpAgain() {
        vault.listChildren(server.root)
        val sent = server.requests.size
        val real = vault.resolve(server.root)
        val shared = Opened(real.node.copy(workspaceId = "0b6c0f4e-0000-4000-8000-00000000beef"), real.metadata)
        var begun = 0
        assertThrows(FamilyFailure::class.java) {
            vault.uploadResult(byteArrayOf(1), "a.txt", null, shared.id, null, null, null, onBegun = { begun++ }, held = shared)
        }
        assertEquals(sent, server.requests.size)
        assertEquals(0, begun)
        // The row held as it was checked is the one written under.
        val made = vault.uploadResult(byteArrayOf(1), "b.txt", null, real.id, null, null, null, onBegun = { begun++ }, held = real)
        assertEquals(server.root, made.node.parentId)
        assertEquals(1, begun)
    }

    /* A family manager's pause answers 403 `held`: the save path reads it as held, never as lost access (DENIED). */
    @Test
    fun aHeldAnswerIsHeldNeverLostAccess() {
        val held = 403 to JSONObject().put("code", "held").put("message", "A group manager has paused changes to this folder.")
        server.extraRoutes = { method, segments, _, _ ->
            when {
                method == "POST" && segments.lastOrNull() == "trash-batch" -> held
                method == "POST" && segments.lastOrNull() == "purge-batch" -> held
                method == "POST" && segments.lastOrNull() == "abort" -> held
                else -> null
            }
        }
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        assertEquals(mapOf("node-x" to SaveItemFate.HELD), writer.trash(listOf("node-x"), vault.workspaceId) { _, _ -> })
        assertEquals(mapOf("node-x" to SaveItemFate.HELD), writer.purge(listOf("node-x"), mapOf("node-x" to MadeAndTrashed(nothingMade(), "then")), vault.workspaceId))
        assertEquals(SaveAbortFate.HELD, vault.api.abortUploadFate("up-x", vault.workspaceId))
        // The reservations ledger keeps it too: nothing ended, asked again after the hold (never taken for gone).
        assertEquals(Reservations.Abort.PENDING, vault.api.abortUpload("up-x", vault.workspaceId))
        // A server before the code says a pause only in words, under `forbidden`: still held.
        assertTrue(ApiError(403, ApiError.LEGACY_HELD, "forbidden").held)
        assertFalse(ApiError(403, "Not allowed.", "forbidden").held)
        server.extraRoutes = null
    }

    /* A folder creation whose answer is lost is sent once more; the 409 for its own id (the first send made it) is the folder. */
    @Test
    fun aFolderCreationSentAgainAfterALostAnswerIsTheFolderTheFirstSendMade() {
        var dropped = false
        server.dropReply = { method, path -> (method == "POST" && path == "drive/folders" && !dropped).also { if (it) dropped = true } }
        val made = vault.createFolder(server.root, "Out")
        assertEquals(2, server.requests.count { it == "POST /api/drive/folders" })
        assertEquals("Out", made.name)
        assertEquals(listOf(made.id), server.children(server.root).filter { it.id == made.id }.map { it.id })
        server.dropReply = null
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /*
     * Every file on this device's disk the app can write to that holds `bytes`. The JVM's temp folder is shared with
     * everything else on the machine (gigabytes, a million files), so there only files written since the test began
     * are read; a staged copy would be one of them. Each file is searched a piece at a time, never read whole.
     */
    private fun holding(bytes: ByteArray, since: Long): List<File> {
        val own = listOf(context.cacheDir, context.filesDir, context.noBackupFilesDir)
            .flatMap { root -> root.walkTopDown().filter { it.isFile }.toList() }
        val temp = File(System.getProperty("java.io.tmpdir")!!).walkTopDown()
            .onFail { _, _ -> }
            .filter { it.isFile && it.lastModified() >= since }
            .toList()
        return (own + temp).distinct().filter { file -> runCatching { contains(file, bytes) }.getOrDefault(false) }
    }

    /* Whether `file` holds `needle` anywhere, read in pieces that overlap by the needle's length. */
    private fun contains(file: File, needle: ByteArray): Boolean {
        val piece = ByteArray(1 shl 16)
        var kept = 0
        file.inputStream().use { input ->
            while (true) {
                val read = input.read(piece, kept, piece.size - kept)
                if (read <= 0) return false
                val end = kept + read
                for (at in 0..end - needle.size)
                    if ((needle.indices).all { piece[at + it] == needle[it] }) return true
                kept = minOf(needle.size - 1, end)
                System.arraycopy(piece, end - kept, piece, 0, kept)
            }
        }
    }

    /* Fails if the result is staged in a file on its way (plaintext on disk while its parts go up), or what lands is not the bytes given. */
    @Test
    fun aResultUploadsFromMemoryNeverTouchingTheDiskAndLandsAsItsBytes() {
        val bytes = "tool output ${UUID.randomUUID()}, never on disk".toByteArray()
        // Two seconds back, for file systems that keep modification times to the second or coarser.
        val since = System.currentTimeMillis() - 2_000
        var onDisk: List<File>? = null
        server.beforeAnswer = { method, path -> if (method == "PUT" && path.startsWith("/store/")) onDisk = holding(bytes, since) }
        val landed = vault.uploadResult(bytes, "out.txt", "text/plain", server.root, null, null, copy = null)
        server.beforeAnswer = null
        assertEquals(emptyList<File>(), onDisk)
        assertEquals("out.txt", server.record(landed.id).name)
        val copy = File.createTempFile("downloaded", ".txt")
        try {
            vault.download(landed.id, copy)
            assertArrayEquals(bytes, copy.readBytes())
        } finally {
            copy.delete()
        }
    }

    /* Fails if a new version that lost the race lands over theirs, or keeps its room reserved. */
    @Test
    fun aNewVersionThatLostTheRaceIsStaleAndItsUploadAborted() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        val startedFrom = doc.node.currentVersion?.id
        assertNotNull(startedFrom)
        // Older than what the file holds: refused by the server at begin, naming the version current there (never looked up
        // again), and nothing begun.
        val listings = server.requests.count { it.contains("/children") }
        val early = assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, "an-older-version", copy = null)
        }
        assertEquals(startedFrom, early.currentVersionId)
        assertEquals(1, server.requests.count { it.endsWith("drive/uploads") })
        assertEquals(listings, server.requests.count { it.contains("/children") })
        assertEquals(0, server.begins.size)
        // Another device saves while this one's bytes go up: the completion is refused, aborted, and stale with theirs.
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/complete")) server.newVersion(id, "theirs".toByteArray()) }
        val raced = assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, startedFrom, copy = null)
        }
        server.beforeAnswer = null
        val theirs = server.node(id).version?.id
        assertEquals(theirs, raced.currentVersionId)
        assertTrue(theirs != startedFrom)
        assertTrue(server.requests.any { it.contains("/abort") })
    }

    /*
     * An editor's or a tool's new version is held to the folder its save checked: a file moved elsewhere while the bytes went
     * up publishes nothing there (stale, naming no version), its room released; moved before begin, nothing is begun.
     * Fails if the version lands on a file that is no longer in the folder the save looked in.
     */
    @Test
    fun aNewVersionOfAFileMovedAwayMeanwhilePublishesNothing() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val elsewhere = server.folder(server.root, "Elsewhere")
        val doc = vault.listChildren(server.root).single { it.id == id }
        val startedFrom = doc.node.currentVersion!!.id
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/complete")) server.moveAs(id, elsewhere) }
        val raced = assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, startedFrom, copy = null)
        }
        server.beforeAnswer = null
        assertNull(raced.currentVersionId)
        assertEquals(startedFrom, server.node(id).version?.id)
        assertEquals(server.root, server.begins.last().getJSONObject("node").getString("expectedParentId"))
        assertTrue(server.requests.any { it.contains("/abort") })
        // Already elsewhere when the save begins: refused at begin (asked, never taken), nothing published.
        val begun = server.begins.size
        val asked = server.requests.count { it.endsWith("drive/uploads") }
        val early = assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, startedFrom, copy = null)
        }
        assertNull(early.currentVersionId)
        assertEquals(asked + 1, server.requests.count { it.endsWith("drive/uploads") })
        assertEquals(begun, server.begins.size)
        assertEquals(startedFrom, server.node(id).version?.id)
    }

    /*
     * A save whose file's folder went to the trash while its bytes went up: nothing lands in the trash, and the save is the
     * moved-or-deleted case (stale, naming no version), never a failure. Fails if it publishes, or if the trashed folder's
     * refusal to list is taken for an error.
     */
    @Test
    fun aNewVersionWhoseFolderWasTrashedMeanwhileIsStaleAndPublishesNothing() {
        val folder = server.folder(server.root, "Notes")
        val id = server.file(folder, "doc.txt", "first".toByteArray())
        vault.listChildren(server.root)
        val doc = vault.listChildren(folder).single { it.id == id }
        val startedFrom = doc.node.currentVersion!!.id
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/complete")) server.trash(folder) }
        val raced = assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, folder, doc, startedFrom, copy = null)
        }
        server.beforeAnswer = null
        assertNull(raced.currentVersionId)
        assertEquals(startedFrom, server.node(id).version?.id)
        assertTrue(server.requests.any { it.contains("/abort") })
    }

    /*
     * A save whose file moved away while its folder was then deleted outright: the folder's listing answers 404, which is
     * the file gone from where it was saved (stale, naming no version), never a failure. Fails if the 404 escapes as an
     * error instead of the moved-or-deleted choices.
     */
    @Test
    fun aNewVersionWhoseFolderWasDeletedMeanwhileIsStale() {
        val folder = server.folder(server.root, "Notes")
        val elsewhere = server.folder(server.root, "Elsewhere")
        val id = server.file(folder, "doc.txt", "first".toByteArray())
        vault.listChildren(server.root)
        val doc = vault.listChildren(folder).single { it.id == id }
        val startedFrom = doc.node.currentVersion!!.id
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path.endsWith("/complete")) {
                server.moveAs(id, elsewhere)
                server.purgeAs(folder)
            }
        }
        val raced = assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, folder, doc, startedFrom, copy = null)
        }
        server.beforeAnswer = null
        assertNull(raced.currentVersionId)
        assertEquals(startedFrom, server.node(id).version?.id)
    }

    /*
     * Save as a copy takes its name and type from the row the editor writes to (a save adopted since, perhaps renamed by
     * someone whose name record doesn't check) and its text from the version read: the copy is signed as the weakest of
     * both, each checked now. Fails if the renamed row's Unverified name is signed as the verified original's.
     */
    @Test
    fun aCopyNamedFromARenamedRowIsNeverSignedAsTheVerifiedSource() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        val alone = SaveRuns.signing(writer.copySources(doc))!!
        assertEquals(Integrity.VERIFIED, alone.metadata)
        // The same file, renamed under a signature this phone can't check.
        val renamed = Opened(doc.node.copy(metadataSigner = Signer(java.util.UUID.randomUUID().toString()), sealed = com.hushos.app.data.drive.Sealed(doc.node.sealed.parts.copy(metadataSignature = "AAAA"))),
            doc.metadata.copy(name = "renamed.txt"))
        val both = SaveRuns.signing(writer.copySources(doc, named = renamed))!!
        assertTrue("the renamed row's name was signed as verified", both.metadata != Integrity.VERIFIED)
        assertEquals(alone.version, both.version)
    }

    /* Whole: from the record a link's file was taken in with to the records the server is given. */
    @Test
    fun aFileOutOfASentArchiveIsMarkedOnTheServerAndAZipWithOneIsToo() = kotlinx.coroutines.runBlocking {
        val sent = mapOf("sent-link" to "l1", "sent-name" to "Erik")
        val inbox = server.folder(server.root, "Inbox")
        server.file(inbox, "Tools.zip", "zip".toByteArray(), attributes = sent + ("x-other" to "1"))
        server.file(inbox, "Notes.txt", "mine".toByteArray())
        val folder = vault.listChildren(server.root).single { it.id == inbox }
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        val run = SaveRun.start(writer, listOf(folder), emptyList(),
            SaveRunJournal(Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile(), SaveRunJournal.Epoch()), pause = {})
        fun stream() = EntryStream(3).apply { write("exe".toByteArray()); finish() }
        val archive = vault.listChildren(inbox).single { it.name == "Tools.zip" }
        run.file("exe".toByteArray(), "Setup.exe", null, writer.copySources(archive))
        run.file(stream(), "Large.exe", null, writer.copySources(archive))
        run.file(stream(), "Inbox.zip", "application/zip", SaveSources.From(Compress.walk(vault, listOf(folder)).sources))
        // Beside the photo value every new file has.
        val marks = vault.listChildren(inbox).associate { it.name to vault.wholeMetadata(it).attributes - com.hushos.core.photoAttribute() }
        val made = sent + ("sent-made" to "1")
        assertEquals("From Erik, by link", com.hushos.app.data.vault.SentBy.of(made)?.line)
        assertEquals(listOf(made, made, mapOf("sent-link" to "l1", "sent-made" to "1"), emptyMap()), listOf("Setup.exe", "Large.exe", "Inbox.zip", "Notes.txt").map { marks[it] })
    }

    /*
     * The editor's folder is the one it opened the file in, never one a later row names: a landed row that shows the file
     * moved elsewhere sets nothing, and looking the file up for the next save lists the editor's folder, where it is gone
     * (the moved-file case). Fails if a moved row's folder becomes where the next save writes.
     */
    @Test
    fun anEditorLooksForItsFileInTheFolderItOpenedNeverWhereALaterRowSays() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val elsewhere = server.folder(server.root, "Elsewhere")
        val doc = vault.listChildren(server.root).single { it.id == id }
        val destination = TextEditing.Destination.of(doc)!!
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        assertEquals(id, writer.editTarget(doc, destination).second?.id)
        server.moveAs(id, elsewhere)
        // The row as this device hears of it now (a completion answered again, a feed): in the other folder.
        val landed = vault.listChildren(elsewhere).single { it.id == id }
        assertFalse(destination.holds(landed))
        val (folder, found) = writer.editTarget(landed, destination)
        assertEquals(server.root, folder.id)
        assertNull(found)
    }

    /*
     * An editor's save and an ordinary replacement begin alike: both name the folder the file is in, with the same fields,
     * so nothing in the request tells the server a file was edited in the app. Fails if either leaves the folder out or
     * the two differ in shape.
     */
    @Test
    fun anEditorsSaveAndAnOrdinaryReplacementBeginAlike() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        var doc = vault.listChildren(server.root).single { it.id == id }
        vault.uploadResult("edited".toByteArray(), doc.name, null, server.root, doc, doc.node.currentVersion!!.id, copy = null)
        val edited = server.begins.last().getJSONObject("node")
        doc = vault.listChildren(server.root).single { it.id == id }
        val replacement = java.io.File.createTempFile("replace", ".txt").apply { writeText("replaced") }
        try {
            vault.upload(replacement, doc.name, null, server.root, doc)
        } finally {
            replacement.delete()
        }
        val ordinary = server.begins.last().getJSONObject("node")
        assertEquals(server.root, edited.getString("expectedParentId"))
        assertEquals(server.root, ordinary.getString("expectedParentId"))
        assertEquals(edited.keys().asSequence().toSortedSet(), ordinary.keys().asSequence().toSortedSet())
        // Each names an editing session of its own, amending nothing: a first save looks like any replacement.
        assertTrue(edited.getString("editSessionId") != ordinary.getString("editSessionId"))
        assertTrue(edited.isNull("amends") && ordinary.isNull("amends"))
    }

    /*
     * One version per editing session (docs/editing-design.md section 6): an editor's later save names its session and the
     * version it amends. Fails if either is not sent.
     */
    @Test
    fun anEditorsLaterSaveNamesItsSessionAndTheVersionItAmends() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        val first = doc.node.currentVersion!!.id
        vault.uploadResult("edited".toByteArray(), doc.name, null, server.root, doc, first, copy = null,
            editSession = EditSessionSave("8c1f1c6e-35b8-4f73-a4a5-0d1d0f1f0e01", first))
        val node = server.begins.last().getJSONObject("node")
        assertEquals("8c1f1c6e-35b8-4f73-a4a5-0d1d0f1f0e01", node.getString("editSessionId"))
        assertEquals(first, node.getString("amends"))
    }

    /*
     * An amend the server refuses for the amend alone (`amendRefused`) reaches the save run as AmendRefused, never as a key
     * that moved (SaveRekeyed), which would keep sending the amend. Fails if the refusal is read as a key change.
     */
    @Test
    fun anAmendRefusedForTheAmendAloneIsSaidSoNotTakenForAKeyChange() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        val current = doc.node.currentVersion!!.id
        server.refuseAmends = true
        assertThrows(AmendRefused::class.java) {
            vault.uploadResult("edited".toByteArray(), doc.name, null, server.root, doc, current, copy = null,
                editSession = EditSessionSave("8c1f1c6e-35b8-4f73-a4a5-0d1d0f1f0e01", current))
        }
        server.refuseAmends = false
        assertEquals(0, server.begins.size)
    }

    /*
     * Whether the version a save started from is still current is the server's to say: a row this phone holds that is behind
     * it (the version the editor just saved, not yet listed) is no reason to refuse. Fails if the vault refuses from its own
     * row (the client-side check the server's replaced).
     */
    @Test
    fun aRowBehindTheVersionTheSaveStartedFromIsNoReasonToRefuse() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        server.newVersion(id, "mine, just saved".toByteArray())
        val mine = server.node(id).version!!.id
        vault.uploadResult("mine again".toByteArray(), doc.name, null, server.root, doc, mine, copy = null)
        assertTrue(server.node(id).version!!.id != mine)
    }

    /*
     * A tool's new version brings the file's record with its bytes, of whatever kind the file is: were it only a picture's,
     * the server could tell which files those are. It must not wait on whom to trust for it: without that the version goes all
     * the same, and the record stays as it was. Fails if the record needs a request of its own, or if the save is refused.
     */
    @Test
    fun aToolsNewVersionBringsItsRecordAndNeedsNoTrustSet() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        val sent = server.requests.size
        vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, doc.node.currentVersion!!.id, copy = null)
        assertEquals(doc.node.metadataVersion.toLong() + 1, server.node(id).metadataVersion.toLong())

        server.failSettingsReads = true
        val blind = Vault(context, DriveApi(Shared.session(context)!!))
        val now = blind.listChildren(server.root).single { it.id == id }
        val (version, envelope) = server.node(id).let { it.metadataVersion to it.metadataEnvelope }
        blind.uploadResult("mine again".toByteArray(), now.name, null, server.root, now, now.node.currentVersion!!.id, copy = null)
        assertTrue(server.node(id).version?.id != now.node.currentVersion!!.id)
        assertEquals(version, server.node(id).metadataVersion)
        assertEquals(envelope, server.node(id).metadataEnvelope)
        assertFalse(server.requests.drop(sent).any { it.contains("/nodes/$id/metadata") })
    }

    /*
     * A tool's new version of a file another device renamed while it went up: the name is theirs, as the server serves it,
     * never the one the upload began from (and nothing is signed again). Fails if the old name is kept for the newer record.
     */
    @Test
    fun aToolsNewVersionOfAFileRenamedMeanwhileTakesTheServersName() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        var renamed = false
        server.beforeAnswer = { method, path ->
            if (!renamed && method == "PUT" && path.startsWith("/store/")) { renamed = true; server.renameAs(id, "renamed.txt") }
        }
        val landed = vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, doc.node.currentVersion!!.id, copy = null)
        server.beforeAnswer = null
        assertTrue(renamed)
        assertEquals("renamed.txt", landed.name)
        assertEquals("renamed.txt", vault.resolve(id).name)
        assertEquals(server.node(id).metadataVersion.toULong(), landed.node.metadataVersion)
    }

    /* A folder's look asks for no next page after a sign-out: it ends unanswered, never counted from what it saw. */
    @Test
    fun aFolderLookAsksForNoPageAfterASignOut() {
        val epoch = SaveRunJournal.Epoch()
        val writer = VaultSaveWriter(vault, epoch) { throw IllegalStateException("not asked") }
        var pages = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "GET" && segments.lastOrNull() == "children") {
                pages++
                // Signed out while the first page was on its way; one more page follows it.
                epoch.end()
                200 to JSONObject().put("folder", server.node(server.root).json()).put("ancestors", org.json.JSONArray())
                    .put("children", org.json.JSONArray()).put("nextCursor", if (pages == 1) "more" else JSONObject.NULL)
            } else null
        }
        assertThrows(SessionEnded::class.java) { writer.lookFolder(server.root, vault.workspaceId) }
        assertEquals(1, pages)
        server.extraRoutes = null
    }

    /*
     * The real vault against the server: another device moves a file into the folder a run made, or saves a newer version of
     * a file in it, which this phone never hears of, and the run is cancelled. The folder is in the Trash with their work in
     * it, listed there to be restored, and nothing was deleted forever; without it the same cancel deletes the folder. A
     * server from before refuses to be told what was made, and nothing is sent it that deletes without looking.
     */
    @Test
    fun whatAnotherDeviceDidInTheRunsFolderSurvivesACancel() {
        val theirs = server.file(server.root, "theirs.txt", "theirs".toByteArray())
        vault.listChildren(server.root)
        val epoch = SaveRunJournal.Epoch()
        val writer = VaultSaveWriter(vault, epoch) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        for (since in listOf("nothing", "moved in", "saved over", "not theirs to delete", "put back", "an older server", "an older server, past its cap")) {
            server.extraRoutes = { method, segments, _, body ->
                when {
                    method == "POST" && segments.lastOrNull() == "trash-batch" ->
                        200 to JSONObject().put("results", org.json.JSONArray((0 until body.getJSONArray("nodeIds").length()).map { i ->
                            val id = body.getJSONArray("nodeIds").getString(i)
                            server.trash(id)
                            JSONObject().put("id", id).put("status", "trashed").put("trashedAt", server.node(id).trashedAt).put("changeSeq", 1)
                        }))
                    // Its body had to have `nodeIds`.
                    since == "an older server" && segments.lastOrNull() == "purge-batch" -> 422 to JSONObject().put("type", "validation")
                    since == "an older server, past its cap" && segments.lastOrNull() == "purge-batch" -> 413 to JSONObject().put("code", "too-large").put("message", "Too much at once.")
                    // A family folder's, for a member who doesn't manage it.
                    since == "not theirs to delete" && segments.lastOrNull() == "purge-batch" ->
                        200 to JSONObject().put("results", org.json.JSONArray((0 until body.getJSONArray("made").length()).map { i ->
                            JSONObject().put("id", body.getJSONArray("made").getJSONObject(i).getString("id")).put("status", "refused").put("reason", "forbidden")
                                .put("message", "Only a family manager can delete this for good.")
                        }))
                    since == "put back" && segments.lastOrNull() == "purge-batch" -> {
                        val made = body.getJSONArray("made")
                        for (i in 0 until made.length()) server.node(made.getJSONObject(i).getString("id")).trashedAt = null
                        null
                    }
                    else -> null
                }
            }
            val run = SaveRun.start(writer, listOf(vault.resolve(server.root)), emptyList(), SaveRunJournal(Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile(), epoch), pause = {})
            val out = run.folder("Out", SaveSources.OwnWriting)
            val inner = run.folder("Inner", SaveSources.OwnWriting, out)
            val file = run.file("made".toByteArray(), "made.txt", "text/plain", SaveSources.OwnWriting, folder = inner)
            // As Compress and a large file out of an archive go up.
            val stream = EntryStream(4, capacity = 4)
            Thread { runCatching { stream.write("zip!".toByteArray()) }; stream.finish() }.start()
            run.file(stream, "made.zip", "application/zip", SaveSources.OwnWriting, folder = out)
            if (since == "moved in") server.moveAs(theirs, inner.id)
            if (since == "saved over") server.newVersion(file.id, "newer".toByteArray())
            val asked = server.requests.size
            val stopped = run.cancel()
            assertEquals(since, when (since) {
                "nothing" -> SaveCleanup.DELETED
                "an older server", "an older server, past its cap" -> SaveCleanup.UNCHECKED_IN_TRASH
                "put back" -> SaveCleanup.PUT_BACK
                else -> SaveCleanup.KEPT_IN_TRASH
            }, stopped.cleanup)
            assertTrue(since, server.requests.drop(asked).none { it.startsWith("DELETE ") })
            if (since == "nothing") {
                assertThrows(AssertionError::class.java) { server.node(out.id) }
                continue
            }
            assertEquals(since, inner.id, server.node(file.id).parentId)
            assertEquals(since, since != "put back", vault.api.trashListing(vault.workspaceId, null).items.any { it.node.id == out.id })
        }
        assertTrue(server.children(server.node(theirs).parentId!!).any { it.id == theirs })
        server.extraRoutes = null
    }

    /* A sign-out during the first of two trash batches sends no second; a purge or an abort sends nothing after it either. */
    @Test
    fun aSignOutBetweenBatchesOrTriesSendsNothingMore() {
        val epoch = SaveRunJournal.Epoch()
        val writer = VaultSaveWriter(vault, epoch) { throw IllegalStateException("not asked") }
        val ids = List(VaultSaveWriter.MAX_TRASH_BATCH + 1) { "node-$it" }
        server.extraRoutes = { method, segments, _, body ->
            when {
                method == "POST" && segments.lastOrNull() == "trash-batch" -> {
                    epoch.end()
                    val sent = body.getJSONArray("nodeIds")
                    200 to JSONObject().put("results", org.json.JSONArray((0 until sent.length()).map { i ->
                        JSONObject().put("id", sent.getString(i)).put("status", "trashed").put("trashedAt", "now").put("changeSeq", 1)
                    }))
                }
                else -> null
            }
        }
        val fates = writer.trash(ids, vault.workspaceId) { _, _ -> }
        assertEquals(1, server.requests.count { it.endsWith("/trash-batch") })
        assertEquals(SaveItemFate.DONE, fates["node-0"])
        assertEquals(SaveItemFate.REFUSED, fates[ids.last()])
        // The one more after a lost answer is a send too: none after a sign-out.
        val later = SaveRunJournal.Epoch()
        val again = VaultSaveWriter(vault, later) { throw IllegalStateException("not asked") }
        server.extraRoutes = null
        server.dropReply = { method, path -> (method == "POST" && path.endsWith("/trash-batch")).also { if (it) later.end() } }
        assertThrows(SessionEnded::class.java) { again.trash(listOf("node-y"), vault.workspaceId) { _, _ -> } }
        assertEquals(2, server.requests.count { it.endsWith("/trash-batch") })
        server.dropReply = null
        // Purge, each asked for by the person: one request per id, none after the sign-out.
        val purging = SaveRunJournal.Epoch()
        val purger = VaultSaveWriter(vault, purging) { throw IllegalStateException("not asked") }
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "DELETE" && segments.size == 3 && segments[1] == "nodes") { purging.end(); 200 to JSONObject() } else null
        }
        val purged = purger.purge(listOf("node-a", "node-b"), null, vault.workspaceId)
        assertEquals(1, server.requests.count { it.startsWith("DELETE ") && it.contains("/nodes/node-") })
        assertEquals(SaveItemFate.REFUSED, purged["node-b"])
        // An abort still finishing: no next try after the sign-out.
        val aborting = SaveRunJournal.Epoch()
        val aborter = VaultSaveWriter(vault, aborting) { throw IllegalStateException("not asked") }
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.lastOrNull() == "abort") {
                aborting.end()
                409 to JSONObject().put("code", "conflict").put("message", "finishing").put("data", JSONObject().put("upload", "completing"))
            } else null
        }
        assertEquals(SaveAbortFate.UNKNOWN, aborter.abortUpload("up", vault.workspaceId, 0L))
        assertEquals(1, server.requests.count { it.contains("/uploads/up/abort") })
        server.extraRoutes = null
    }

    /* An abort answered "still finishing" is asked again, and settles as the server then says. */
    @Test
    fun anUploadStillFinishingIsAskedAgainBeforeTheCleanUpDecides() {
        val replies = ArrayDeque(listOf("completing", "completed"))
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.lastOrNull() == "abort" && replies.isNotEmpty())
                409 to JSONObject().put("code", "conflict").put("message", "finishing").put("data", JSONObject().put("upload", replies.removeFirst()))
            else null
        }
        val writer = VaultSaveWriter(vault) { throw IllegalStateException("not asked") }
        assertEquals(SaveAbortFate.FINISHED, writer.abortUpload("up", server.workspace))
        assertTrue(replies.isEmpty())
        // Still finishing after every try: no answer, never finished (its node is published only once it completes).
        replies.addAll(List(5) { "completing" })
        assertEquals(SaveAbortFate.UNKNOWN, writer.abortUpload("up", server.workspace, 0L))
        // A self-hosted server from before `data.upload` says which in words.
        val words = ArrayDeque(listOf(DriveApi.STILL_FINISHING, DriveApi.ALREADY_FINISHED, "Something else."))
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.lastOrNull() == "abort" && words.isNotEmpty())
                409 to JSONObject().put("code", "conflict").put("message", words.removeFirst())
            else null
        }
        assertEquals(SaveAbortFate.FINISHED, writer.abortUpload("up", server.workspace, 0L))
        assertEquals(SaveAbortFate.UNKNOWN, writer.abortUpload("up", server.workspace, 0L))
    }

    /* Fails if the page of something in front of the server counts as its word that the upload was let go of, or isn't there. */
    @Test
    fun aPageSaysNothingOfAnUpload() {
        val writer = VaultSaveWriter(vault) { throw IllegalStateException("not asked") }
        for (status in listOf(200, 403, 404)) {
            server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "abort") status to JSONObject() else null }
            assertEquals("$status", SaveAbortFate.UNKNOWN, writer.abortUpload("up", server.workspace, 0L))
        }
    }

    /* A new folder's id is heard before its creation is sent; a throw from the hearer sends nothing. */
    @Test
    fun aNewFoldersIdIsHeardBeforeItsCreationIsSent() {
        val existedWhenHeard = ArrayList<Boolean>()
        val made = vault.createFolder(server.root, "Out", onMinted = { id -> existedWhenHeard += server.requests.any { it.startsWith("POST") && it.contains("/folders") } })
        assertEquals(listOf(false), existedWhenHeard)
        assertEquals("Out", server.record(made.id).name)
        val sent = server.requests.count { it.startsWith("POST") && it.contains("/folders") }
        assertThrows(IllegalStateException::class.java) { vault.createFolder(server.root, "Refused", onMinted = { throw IllegalStateException("not recorded") }) }
        assertEquals(sent, server.requests.count { it.startsWith("POST") && it.contains("/folders") })
    }

    /*
     * The run's row refused at begin: no part and no completion are sent, the reservation is aborted, and one whose abort got
     * no answer is left idle, for settleAll to settle (apps/android/AGENTS.md, failed records). Fails if a failed begin note
     * leaves the reservation marked active, skipped until the process restarts.
     */
    @Test
    fun aBeginWhoseRowCannotBeWrittenSendsNothingAndLeavesItsReservationToSettle() {
        val parts = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { method, path -> if (method == "PUT" && path.startsWith("/store/")) parts.incrementAndGet() }
        var aborts = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.lastOrNull() == "abort" && aborts++ == 0) 503 to JSONObject().put("message", "unavailable") else null
        }
        val begun = ArrayList<String>()
        assertThrows(SaveUnrecorded::class.java) {
            vault.uploadResult("tool output".toByteArray(), "out.txt", null, server.root, null, null, copy = null,
                onBegun = { begun += it.uploadId; throw SaveUnrecorded(java.io.IOException("full")) })
        }
        server.beforeAnswer = null
        assertEquals(0, parts.get())
        assertTrue(server.requests.none { it.contains("/complete") })
        val settled = ArrayList<String>()
        Reservations.settleAll(context) { id, ws -> settled += id; vault.api.abortUpload(id, ws) }
        assertEquals(begun, settled)
    }

    /*
     * Whoever saves may no longer once the server has given the upload its room. Fails if a byte of the file is sent, or if the room stays
     * taken.
     */
    @Test
    fun aSaveWhoseAccessGoesWhileItsRoomIsReservedSendsNothing() {
        val parts = java.util.concurrent.atomic.AtomicInteger()
        val begun = java.util.concurrent.atomic.AtomicInteger()
        val run = SaveRun.start(VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }, listOf(vault.resolve(server.root)), emptyList(),
            SaveRunJournal(Files.createTempDirectory("save-runs").resolve(SaveRunJournal.FILE).toFile(), SaveRunJournal.Epoch()), pause = {})
        // The clean-up's look: nothing was made.
        server.extraRoutes = { method, segments, _, body ->
            if (method == "POST" && segments.lastOrNull() == "trash-batch") body.getJSONArray("nodeIds").let { ids ->
                200 to JSONObject().put("results", org.json.JSONArray((0 until ids.length()).map { JSONObject().put("id", ids.getString(it)).put("status", "refused").put("reason", "not-found") }))
            } else null
        }
        run.holdTo { begun.get() == 0 }
        server.beforeAnswer = { method, path ->
            if (method == "PUT" && path.startsWith("/store/")) parts.incrementAndGet()
            if (method == "POST" && path.endsWith("/uploads")) begun.incrementAndGet()
        }
        assertThrows(Exception::class.java) { run.file("mine".toByteArray(), "a.txt", null, SaveSources.OwnWriting) }
        server.beforeAnswer = null
        assertEquals(1, begun.get())
        assertEquals(0, parts.get())
        assertTrue(server.requests.none { it.contains("/complete") })
        assertTrue(server.requests.any { it.contains("/abort") })
    }

    /* The next free name comes from each row as served now: a child another device renamed is taken by its new name. */
    @Test
    fun theNextFreeNameSeesAChildRenamedElsewhere() {
        val id = server.file(server.root, "report.pdf", "x".toByteArray())
        val root = vault.listChildren(server.root)
        assertTrue(root.any { it.name == "report.pdf" })
        server.renameAs(id, "summary.pdf")
        val folder = vault.nodes.row(server.workspace, server.root) ?: Opened(NodeView(server.root, server.workspace, null, "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null),
            com.hushos.core.NodeMetadata("root", null, null, null, emptyMap()))
        val names = VaultSaveWriter(vault) { throw IllegalStateException("not asked") }.names(folder)
        assertTrue(names.toString(), "summary.pdf" in names)
        assertFalse(names.toString(), "report.pdf" in names)
    }

    /* A new file's 409 that is not the completion's `conflicted` ("This upload was cancelled") is no key change. */
    @Test
    fun aCancelledUploadIsNotTakenForAKeyChange() {
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.lastOrNull() == "complete") 409 to JSONObject().put("code", "conflict").put("message", "This upload was cancelled.")
            else null
        }
        val thrown = runCatching { vault.uploadResult("mine".toByteArray(), "new.txt", null, server.root, null, null, copy = null) }.exceptionOrNull()
        assertTrue("$thrown", thrown is ApiError && thrown !is SaveRekeyed)
    }

    /* A completion refused only because the file was re-keyed (its version unchanged): sealed afresh, never stale, never failed. */
    @Test
    fun aKeyOnlyRefusalAtCompletionIsRekeyedAndAFileGoneIsStale() {
        val id = server.file(server.root, "doc.txt", "first".toByteArray())
        val doc = vault.listChildren(server.root).single { it.id == id }
        var refused = false
        server.extraRoutes = { method, segments, _, _ ->
            if (!refused && method == "POST" && segments.lastOrNull() == "complete") {
                refused = true
                409 to JSONObject().put("code", "conflict").put("message", "This file changed while it was uploading.")
                    .put("data", JSONObject().put("conflicted", true).put("currentVersionId", doc.node.currentVersion!!.id))
            } else null
        }
        assertThrows(SaveRekeyed::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, doc.node.currentVersion!!.id, copy = null)
        }
        // The same refusal for a file no longer in its folder: stale, never a new file where it was.
        refused = false
        server.trash(id)
        assertEquals(null, assertThrows(SaveStale::class.java) {
            vault.uploadResult("mine".toByteArray(), doc.name, null, server.root, doc, doc.node.currentVersion!!.id, copy = null)
        }.currentVersionId)
    }
}
