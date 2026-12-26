package com.hushos.app.data.drive

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.trust.unverifiedOf
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.photoMark
import com.hushos.core.Integrity
import com.hushos.core.deviceRemember
import com.hushos.core.photoAttribute
import java.util.concurrent.CopyOnWriteArrayList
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
import java.util.UUID

/*
 * A drive's rows whose JSON, envelopes and signatures only the mirror has (Sealed.kt): what is said and done of one that
 * can't be read back. The real Vault, Mirror and DriveApi against FakeDrive; the mirror's file is changed under them.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class KeptRowsTest {
    private val server = FakeDrive()
    private lateinit var context: Context

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("kept-rows-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
    }

    @After
    fun close() {
        freshMirror()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun freshMirror() {
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        context.deleteDatabase("mirror.db")
    }

    private fun vault() = Vault(context, DriveApi(Shared.session(context)!!))

    private fun onDisk(vararg sql: String) = SQLiteDatabase.openDatabase(context.getDatabasePath("mirror.db").path, null, SQLiteDatabase.OPEN_READWRITE).use { db -> sql.forEach(db::execSQL) }

    private fun Vault.verdict(id: String) = unverifiedOf(item(id)!!.node, trust())?.integrity
    private fun Vault.names(folder: String) = catalogueChildren(folder)?.map { it.name }

    /*
     * Its row gone from the mirror, there as something else, unreadable, or the whole table out of reach: the file is "Couldn't
     * check", still in its folder under its name, and neither unread nor gone. Read back again, it is verified as it was, with
     * nothing asked. Fails if a row that can't be read counts as unsigned, tampered with or deleted, or if one already checked
     * takes the server to check again.
     */
    @Test
    fun aRowThatCantBeReadBackCouldntBeChecked() {
        val folder = server.folder(server.root, "Trips")
        val id = server.file(folder, "Plan.txt", "1".toByteArray())
        val other = server.file(folder, "Zoo.txt", "2".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        val trust = vault.trust()
        assertFalse("only its digest is held", vault.item(id)!!.node.sealed.atHand)
        assertNull(vault.verdict(id))
        onDisk("CREATE TABLE aside AS SELECT * FROM nodes")
        val put = "UPDATE nodes SET json = (SELECT json FROM aside WHERE aside.id = nodes.id)"
        for ((lost, back) in listOf(
            "DELETE FROM nodes WHERE id = '$id'" to "INSERT INTO nodes SELECT * FROM aside WHERE id = '$id'",
            "UPDATE nodes SET json = (SELECT json FROM aside WHERE id = '$other') WHERE id = '$id'" to put,
            "UPDATE nodes SET json = replace(json, '\"changeSeq\":', '\"changeSeq\":9') WHERE id = '$id'" to put,
            "UPDATE nodes SET json = '{' WHERE id = '$id'" to put,
            "ALTER TABLE nodes RENAME TO elsewhere" to "ALTER TABLE elsewhere RENAME TO nodes",
        )) {
            onDisk(lost)
            val asked = server.requests.size
            assertEquals(lost, Integrity.UNCHECKED, unverifiedOf(vault.item(id)!!.node, trust)?.integrity)
            assertThrows(RowUnread::class.java) { vault.item(id)!!.node.whole() }
            assertEquals(listOf("Plan.txt", "Zoo.txt"), vault.names(folder))
            assertNull(vault.nodes.unread(vault.workspaceId, id))
            onDisk(back)
            assertNull(back, unverifiedOf(vault.item(id)!!.node, trust))
            assertEquals("nothing asked to check it", emptyList<String>(), server.requests.drop(asked))
        }
    }

    /*
     * A file's photo value is left out of its row, and whatever seals its record again reads it back first: its name and the
     * photo's details stay as they were. Where it can't be read nothing is sent. Fails if a rename, a move or a copy loses when
     * and where a photo was taken, or writes something else in its place.
     */
    @Test
    fun aRecordSealedAgainKeepsItsPhotoValue() {
        val folder = server.folder(server.root, "Trips")
        val value = "p".repeat(230)
        val id = server.file(server.root, "one.jpg", "1".toByteArray(), attributes = mapOf(photoAttribute() to value, "x-other" to "1"))
        val vault = vault()
        vault.buildCatalogue()
        val held = vault.item(id)!!.metadata
        assertFalse("not in the row", held.toString().contains(value))
        assertThrows("nor sealed from it", IllegalStateException::class.java) { held.attributes.toMap() }
        fun said(id: String) = server.record(id).run { name to attributes }

        onDisk("CREATE TABLE aside AS SELECT * FROM nodes", "DELETE FROM nodes WHERE id = '$id'")
        val sent = java.util.concurrent.CopyOnWriteArrayList<String>()
        // The row's own two ways back, the feed and its folder's listing, get no answer.
        var asked = 0
        server.beforeAnswer = { method, path ->
            if (method != "GET") { if (path.startsWith("drive/")) sent += path }
            else if (path.endsWith("/changes") || path.endsWith("/children")) { asked++; throw java.io.IOException("dropped") }
        }
        assertThrows(Exception::class.java) { vault.rename(id, "lost.jpg") }
        val once = asked
        assertThrows(Exception::class.java) { vault.copy(id, folder, "lost.jpg") }
        server.beforeAnswer = null
        assertTrue("$once then $asked asked for", once > 0 && asked > once)
        assertEquals("written without it", emptyList<String>(), sent)
        assertEquals("one.jpg" to mapOf(photoAttribute() to value, "x-other" to "1"), said(id))
        onDisk("INSERT INTO nodes SELECT * FROM aside WHERE id = '$id'")

        val attributes = said(id).second
        assertEquals("two.jpg", vault.rename(id, "two.jpg").name)
        assertEquals("two.jpg" to attributes, said(id))
        // From the row the rename answered with, which the mirror doesn't have.
        vault.move(id, folder)
        vault.rename(id, "three.jpg")
        assertEquals("three.jpg" to attributes, said(id))
        val copy = vault.copy(id, server.root, "copy.jpg")
        assertEquals("copy.jpg" to attributes, said(copy.id))
        vault.sync()
        vault.rename(copy.id, "four.jpg")
        assertEquals("four.jpg" to attributes, said(copy.id))
    }

    /*
     * A photo's row can't be read back when its delete is undone, as when another part of the app has filed a later one: the
     * server has put it back. Fails if the undo then says that it didn't.
     */
    @Test
    fun aDeleteIsUndoneWithoutThePhotoValue() {
        val id = server.file(server.root, "one.jpg", "1".toByteArray(), attributes = mapOf(photoAttribute() to "p".repeat(230)))
        val vault = vault()
        vault.buildCatalogue()
        val photo = vault.resolve(id)
        vault.trash(id)
        onDisk("DELETE FROM nodes WHERE id = '$id'")
        val back = kotlinx.coroutines.runBlocking { vault.restoreMany(listOf(photo)) }.single()
        assertEquals("one.jpg", back.getOrThrow().name)
        assertEquals(photo.metadata.attributes.photoMark, back.getOrThrow().metadata.attributes.photoMark)
    }

    /*
     * Another device gave the photo another value before a version of it is restored here: the answer brings that record. Fails if
     * the row keeps the mark of the one before: the file then couldn't be renamed or copied until it is read again.
     */
    @Test
    fun aRestoredVersionTakesTheMarkOfTheRecordItCameWith() {
        val theirs = mapOf(photoAttribute() to "q".repeat(230))
        val before = listOf(mapOf(photoAttribute() to "p".repeat(230)), emptyMap())
        val ids = before.map { server.file(server.root, "one.jpg", "1".toByteArray(), attributes = it) }
        val vault = vault()
        vault.buildCatalogue()
        for (id in ids) {
            val version = vault.versions(vault.resolve(id)).single()
            server.renameAs(id, "one.jpg", theirs, mime = "image/jpeg")
            server.extraRoutes = { _, segments, _, _ ->
                val done = org.json.JSONObject().put("id", id).put("status", "restored").put("node", server.node(id).json())
                if (segments.takeLast(1) == listOf("restore")) 200 to org.json.JSONObject().put("results", org.json.JSONArray().put(done)) else null
            }
            vault.restoreVersion(version, id)
            vault.rename(id, "two.jpg")
            assertEquals("two.jpg" to theirs, server.record(id).run { name to attributes })
        }
    }

    /*
     * A name so long that the record has no room for the photo value goes without it, and the file can be named again at once.
     * Fails if the row still says it has the value: nothing could be written to the file until it is read again.
     */
    @Test
    fun aRecordWithoutRoomForThePhotoValueCanBeSealedAgain() {
        val others = mapOf("x-other" to "o".repeat(3_600))
        val id = server.file(server.root, "one.jpg", "1".toByteArray(), attributes = others + (photoAttribute() to "p".repeat(230)))
        val vault = vault()
        vault.buildCatalogue()
        vault.rename(id, "n".repeat(240) + ".jpg")
        assertEquals("the value took the room", others, server.record(id).attributes)
        vault.rename(id, "two.jpg")
        assertEquals("two.jpg" to others, server.record(id).run { name to attributes })
    }

    /*
     * Another part of the app has the mirror past what this one read: a check of the older row can't be made, its content opens
     * all the same once the feed was asked, and what would be signed from the older record is refused as changed. Then the sync
     * brings the row. Fails if the newer row is taken for the one held, or if the person is told that the file is gone.
     */
    @Test
    fun aRowMovedOnElsewhereIsReadAgainFromTheFeed() {
        val renamed = server.file(server.root, "before.txt", "1".toByteArray())
        val written = server.file(server.root, "written.txt", "2".toByteArray())
        val (app, files) = vault() to vault()
        app.buildCatalogue()
        files.buildCatalogue()
        server.renameAs(renamed, "after.txt")
        server.newVersion(written, "3".toByteArray())
        files.sync()
        val (old, stale) = app.item(renamed)!! to app.item(written)!!
        assertEquals(Integrity.UNCHECKED, app.verdict(renamed))
        assertEquals("the version it has is still its own", old.node.currentVersion!!.id, app.openVersion(old).versionId)
        assertEquals("after.txt", app.item(renamed)!!.name)
        assertNull(app.verdict(renamed))
        assertEquals("It changed meanwhile. Try again.", assertThrows(Refused::class.java) { app.openVersion(stale) }.message)
        assertEquals("Kept.txt", app.rename(renamed, "Kept.txt").name)
    }

    /*
     * What a long sync brought can't be read back to be filed (gone wrong in the mirror, or a later row there by then): the row held
     * stays with its key, a new one waits as one that didn't open, and the Trash isn't answered from here. The next sync has both,
     * with nothing new from the server. Fails if a missed change is passed over until the item changes again, or if a half-read
     * row takes the place of the one held.
     */
    @Test
    fun aSyncAsksAgainForWhatItCouldntReadBack() {
        val folder = server.folder(server.root, "Trips")
        val held = server.file(folder, "before.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        assertNotNull(vault.catalogueFiled)
        vault.syncInFull = 0
        server.renameAs(held, "after.txt")
        val fresh = server.file(folder, "fresh.txt", "2".toByteArray())
        onDisk("CREATE TRIGGER later AFTER INSERT ON nodes BEGIN UPDATE nodes SET json = CASE id WHEN '$held' THEN '{' ELSE replace(json, '\"kind\":', '\"later\":1,\"kind\":') END WHERE id = NEW.id; END")
        vault.sync()
        assertEquals(listOf("before.txt"), vault.names(folder))
        assertNotNull(vault.nodes.key(vault.workspaceId, held))
        assertNotNull(vault.nodes.unread(vault.workspaceId, fresh))
        assertNull("not everything is filed", vault.catalogueFiled)
        onDisk("DROP TRIGGER later")
        val touched = vault.sync()!!
        assertEquals(listOf("after.txt", "fresh.txt"), vault.names(folder))
        assertTrue("the screens hear of both", touched.containsAll(listOf(held, fresh, folder)))
        assertNotNull(vault.catalogueFiled)
        assertNull(vault.verdict(held))
    }

    /*
     * The mirror was left with a file's row from before its rename, and says so again to the next sync: that isn't the row that was
     * missed, so the feed is asked. Fails if the older row is filed for it: the feed is past the rename, and the old name would stay.
     */
    @Test
    fun anOlderRowInTheMirrorIsNoAnswerForTheOneMissed() {
        val id = server.file(server.root, "before.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        vault.syncInFull = 0
        onDisk("CREATE TABLE was AS SELECT id, json FROM nodes")
        server.renameAs(id, "after.txt")
        onDisk("CREATE TRIGGER older AFTER INSERT ON nodes BEGIN UPDATE nodes SET json = (SELECT json FROM was WHERE id = NEW.id) WHERE id = NEW.id; END")
        vault.sync()
        assertEquals("before.txt", vault.item(id)!!.name)
        assertNull(vault.catalogueFiled)
        onDisk("DROP TRIGGER older")
        onDisk("DROP TABLE was")
        vault.sync()
        assertEquals("after.txt", vault.item(id)!!.name)
        assertNotNull(vault.catalogueFiled)
    }

    /*
     * A row is still missed, another file is new, and the server answers the first question of the sync but not the one for the missed
     * row: the new file is there at once, the missed one waits, and the next sync has it. Fails if the first answer's changes are lost
     * with the second question's: the feed is past them, and the Trash would be answered as if all were filed.
     */
    @Test
    fun aMissedRowsFailedQuestionLosesNothingElse() {
        val folder = server.folder(server.root, "Trips")
        val held = server.file(folder, "before.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        vault.syncInFull = 0
        server.renameAs(held, "after.txt")
        onDisk("CREATE TRIGGER broken AFTER INSERT ON nodes BEGIN UPDATE nodes SET json = '{' WHERE id = NEW.id; END")
        vault.sync()
        onDisk("DROP TRIGGER broken")
        server.file(folder, "fresh.txt", "2".toByteArray())
        var asked = 0
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "changes" && asked++ == 1) 500 to org.json.JSONObject().put("message", "Not now.") else null }
        val touched = try { vault.sync()!! } finally { server.extraRoutes = null }
        assertEquals("the second question failed", 2, asked)
        assertEquals(listOf("before.txt", "fresh.txt"), vault.names(folder))
        assertTrue("the screens hear of the new file", folder in touched)
        assertNull("not everything is filed", vault.catalogueFiled)
        vault.sync()
        assertEquals(listOf("after.txt", "fresh.txt"), vault.names(folder))
        assertNotNull(vault.catalogueFiled)
    }

    /* An ordinary sync files what it brought as it came, whatever became of the mirror's copy meanwhile. Fails if it reads that back first. */
    @Test
    fun anOrdinarySyncNeedsNothingReadBack() {
        val held = server.file(server.root, "before.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        server.renameAs(held, "after.txt")
        onDisk("CREATE TRIGGER broken AFTER INSERT ON nodes BEGIN UPDATE nodes SET json = '{' WHERE id = NEW.id; END")
        vault.sync()
        assertEquals("after.txt", vault.item(held)!!.name)
        assertNotNull(vault.catalogueFiled)
    }

    /*
     * A row the mirror no longer gives back, with nothing new of it on the server: its content opens and it can be renamed, from a
     * fresh listing, and it is verified again from then on. Fails if it stays "Couldn't check" for good, or if the listing's row,
     * the same as the one held, is thrown away for the one that can't be read.
     */
    @Test
    fun aRowTheMirrorLostIsTakenFromTheServer() {
        val folder = server.folder(server.root, "Trips")
        val id = server.file(folder, "Plan.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        val trust = vault.trust()
        onDisk("DELETE FROM nodes WHERE id = '$id'")
        val drawn = vault.item(id)!!
        assertEquals(Integrity.UNCHECKED, unverifiedOf(drawn.node, trust)?.integrity)
        assertEquals(drawn.node.currentVersion!!.id, vault.openVersion(drawn).versionId)
        assertNull(unverifiedOf(vault.item(id)!!.node, trust))
        assertEquals("Kept.txt", vault.rename(id, "Kept.txt").name)
    }

    /* The same for an earlier version made the current one again. Fails if it is told that the file changed, for good. */
    @Test
    fun aVersionOfARowTheMirrorLostIsRestored() {
        val folder = server.folder(server.root, "Trips")
        val id = server.file(folder, "Plan.txt", "1".toByteArray())
        val old = server.node(id).version!!.id
        server.newVersion(id, "2".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        val from = vault.versions(vault.item(id)!!).single { it.id == old }
        onDisk("DELETE FROM nodes WHERE id = '$id'")
        vault.restoreVersion(from, id)
        assertEquals(old, server.node(id).version!!.id)
    }

    /*
     * The same row's small picture, looked for on this phone alone while hundreds fly by. Fails if a row that can't be read back
     * takes the server for each of them.
     */
    @Test
    fun aKeptPictureOfARowTheMirrorLostAsksNobody() {
        val small = ByteArray(600) { (it % 199).toByte() }
        val id = server.file(server.root, "Dunes.jpg", ByteArray(2000) { it.toByte() }, mime = "image/jpeg", thumbnail = small)
        vault().apply { buildCatalogue(); thumbnail(id) }
        val vault = vault().apply { buildCatalogue() }
        assertArrayEquals(small, vault.keptThumbnail(vault.item(id)!!))
        onDisk("DELETE FROM nodes WHERE id = '$id'")
        val asked = CopyOnWriteArrayList<String>()
        server.beforeAnswer = { _, path -> asked += path }
        assertNull(vault.keptThumbnail(vault.item(id)!!))
        assertEquals(emptyList<String>(), asked)
    }

    /*
     * Someone else saves the file while it is edited here, and the mirror has theirs: a copy of what was edited is still signed as
     * the row it was opened as was checked. Fails if Save as a copy needs that row from a mirror that has only the newer one.
     */
    @Test
    fun aCopyIsSignedAsTheRowTheEditorOpenedOnceTheFileMovedOn() {
        val id = server.file(server.root, "Plan.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        val writer = com.hushos.app.data.transfers.VaultSaveWriter(vault) { throw IllegalStateException("not asked") }
        val opened = writer.editTarget(vault.item(id)!!).second!!
        val before = writer.copySources(opened)
        server.newVersion(id, "theirs".toByteArray())
        vault.sync()
        assertEquals(before, writer.copySources(opened))
    }

    /*
     * A file opened early from the phone's copy, renamed elsewhere since, whose newer row can't be read back as the whole tree takes
     * over: it stays as it opened, and the next sync has the new name. Fails if it is let go of before the newer row is in hand: a
     * file that opened would turn into one that can't be read. Nor is anything replaced over it until then: it is drawn where it was,
     * and a replacement would follow it to where it is.
     */
    @Test
    fun aRowOpenedEarlyStaysUntilTheOneInItsPlaceIsRead() {
        val folder = server.folder(server.root, "Trips")
        val id = server.file(folder, "before.txt", "1".toByteArray())
        val gone = server.folder(server.root, "Gone")
        vault().run { loadWorkspace(); buildCatalogue() }
        server.renameAs(id, "after.txt")
        server.bury(gone)
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        assertTrue("opened early", "before.txt" in vault.listFromDevice(folder)!!.rows.map { it.name })
        // As the build has read the mirror's rows and goes on to open them.
        onDisk("CREATE TRIGGER late AFTER DELETE ON purged BEGIN UPDATE nodes SET json = '{' WHERE id = '$id'; END")
        vault.buildCatalogue()
        assertEquals(listOf("before.txt"), vault.names(folder))
        assertNull(vault.nodes.unread(vault.workspaceId, id))
        assertEquals(setOf(id), vault.notReplaceableIn(folder, listOf(vault.item(id)!!)))
        onDisk("DROP TRIGGER late")
        vault.sync()
        assertEquals(emptySet<String>(), vault.notReplaceableIn(folder, listOf(vault.item(id)!!)))
        assertEquals(listOf("after.txt"), vault.names(folder))
    }

    /*
     * The disk fails as a sync reads back what it brought: that sync isn't done, though the mirror has its changes, and the next
     * one has them all, with nothing new from the server. Fails if a disk's failure is taken for a row that isn't there: the
     * sync would go past a rename and a new file, and neither would be seen until it changed again.
     */
    @Test
    fun aDiskThatFailsAsASyncReadsItsRowsBackLosesNoChange() {
        val folder = server.folder(server.root, "Trips")
        val held = server.file(folder, "before.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        vault.syncInFull = 0
        // Too large for one read: the row is there, and reading it is what fails.
        onDisk("CREATE TABLE aside (id TEXT, json TEXT)",
            "CREATE TRIGGER failing AFTER INSERT ON nodes BEGIN INSERT INTO aside VALUES (NEW.id, NEW.json); UPDATE nodes SET json = hex(zeroblob(4000000)) WHERE id = NEW.id; END")
        server.renameAs(held, "after.txt")
        server.file(folder, "fresh.txt", "2".toByteArray())
        assertThrows(android.database.SQLException::class.java) { vault.sync() }
        assertEquals("what was held is still listed", "before.txt", vault.item(held)!!.name)
        onDisk("DROP TRIGGER failing", "UPDATE nodes SET json = (SELECT json FROM aside WHERE aside.id = nodes.id) WHERE id IN (SELECT id FROM aside)")
        vault.sync()
        assertEquals(listOf("after.txt", "fresh.txt"), vault.names(folder))
    }

    /* Many are read back in parts, never one by one, and one that is missing leaves the others their answers. Fails if each row is a read of its own. */
    @Test
    fun manyAreReadBackInParts() {
        fun row(id: String) = NodeView(id, "w", null, "file", 1uL, 1uL, "key $id", 1uL, "name $id", null, null, null, null, rawJson = "{\"id\":\"$id\"}")
        val reads = ArrayList<Int>()
        val kept = object : KeptRows {
            override fun kept(workspaceId: String, ids: Collection<String>) = ids.filter { it != "7" }.associateWith(::row).also { reads.add(ids.size) }
        }
        val rows = (0 until 1_200).map { row("$it").keptBy(kept).light() }
        val names = rows.readInParts { it.metadataEnvelope }
        assertEquals(listOf(500, 500, 200), reads)
        assertEquals((0 until 1_200).map { if (it == 7) null else "name $it" }, names)
        assertTrue(rows.none { it.sealed.atHand })
    }

    /*
     * A row another part of the app opened is held by both, and read back from the mirror after that part was let go of. Fails if
     * the row keeps the vault that read it in memory, with its keys and its whole list.
     */
    @Test
    fun aRowDoesNotHoldTheVaultThatReadIt() {
        val id = server.file(server.root, "Plan.txt", "1".toByteArray())
        val app = vault()
        val files = vault().let { files ->
            files.buildCatalogue()
            app.buildCatalogue()
            assertTrue(app.item(id) === files.item(id))
            java.lang.ref.WeakReference(files)
        }
        val until = System.currentTimeMillis() + 10_000
        while (files.get() != null && System.currentTimeMillis() < until) { System.gc(); Thread.sleep(50) }
        assertNull("let go of", files.get())
        assertEquals(app.item(id)!!.node.currentVersion!!.id, app.openVersion(app.item(id)!!).versionId)
    }

    private val drive = UUID(0, 1).toString()

    private fun row(number: Int, changeSeq: Int) = NodeChange(
        "node", changeSeq,
        NodeView.from(
            JSONObject().put("id", UUID(1, number.toLong()).toString()).put("workspaceId", drive).put("parentId", drive).put("kind", "folder").put("keyEpoch", 1)
                .put("parentKeyEpoch", 1).put("keyEnvelope", "key").put("metadataVersion", 1).put("metadataEnvelope", "name").put("changeSeq", changeSeq)
                .put("updatedAt", java.time.Instant.ofEpochMilli(changeSeq * 1000L).toString()),
        ),
        null,
    )

    /*
     * Rows asked for by their ids are found by them and read in the order they lie on the disk. Fails if SQLite goes by the
     * workspace instead: it then reads every row of the drive for each few hundred, and a drive of 100,000 files opens half a
     * minute later. And if it reads them in the order of their ids, which jumps about the disk.
     */
    @Test
    fun rowsAskedForByIdAreFoundByIt() {
        val ids = (1..3).map { UUID(1, it.toLong()).toString() }
        val mirror = Mirror.shared(context)
        mirror.apply(drive, (1..5).map { row(it, it) }, 5)
        val plan = mirror.readableDatabase.rawQuery("EXPLAIN QUERY PLAN " + Mirror.named(ids.size), arrayOf(drive) + ids).use { steps ->
            generateSequence { if (steps.moveToNext()) steps.getString(steps.getColumnIndexOrThrow("detail")) else null }.toList()
        }
        assertTrue(plan.toString(), plan.first().endsWith("(rowid=?)"))
        assertTrue(plan.toString(), plan.last().endsWith("(id=?)"))
        assertFalse(plan.toString(), plan.any { it.contains("nodes_workspace") })
        assertEquals(ids.toSet(), mirror.rowsWith(drive, ids).map { it.id }.toSet())
        assertEquals("none of another drive's", emptyList<NodeView>(), mirror.rowsWith(UUID(0, 2).toString(), ids))
    }

    /*
     * The whole drive is read in parts, and others may write between them. Fails if a row changed or added meanwhile is missing,
     * is there twice, or is there as it was before, whether the place read last is before or behind it.
     */
    @Test
    fun aRowWrittenWhileTheDriveIsReadIsNotLost() {
        val many = Mirror.ROWS * 2 + 10
        val written = many + 100
        val changed = listOf(1, Mirror.ROWS, Mirror.ROWS + 1, many)
        for (read in listOf<(Mirror) -> List<Pair<String, Long?>>>(
            { mirror -> mirror.rows(drive).map { it.id to it.updatedMillis } }, { mirror -> mirror.shapes(drive)!!.map { it.id to it.updatedMillis } },
        )) {
            freshMirror()
            val mirror = Mirror.shared(context)
            mirror.apply(drive, (1..many).map { row(it, it) }, many)
            var parts = 0
            mirror.betweenParts = { if (parts++ == 0) mirror.apply(drive, (changed + (many + 1)).map { row(it, written) }, written) }
            val found = read(mirror)
            val expected = (1..many + 1).associate { UUID(1, it.toLong()).toString() to if (it in changed || it > many) written * 1000L else it * 1000L }
            assertEquals("in parts", 3, parts)
            assertEquals("each once", expected.size, found.size)
            assertEquals(expected, found.toMap())
        }
    }
}
