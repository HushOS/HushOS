package com.hushos.app.data.drive

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.trust.unverifiedOf
import com.hushos.app.data.vault.Vault
import com.hushos.core.Integrity
import com.hushos.core.deviceRemember
import org.junit.After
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
     * What a sync brought can't be read back as it came (another part of the app wrote a later row over it meanwhile): the row held
     * stays with its key, a new one waits as one that didn't open, and both are there with the next change. Fails if either
     * is lost from its folder, or if a half-read row takes the place of the one held.
     */
    @Test
    fun aSyncThatCantReadARowBackKeepsTheOneHeld() {
        val folder = server.folder(server.root, "Trips")
        val held = server.file(folder, "before.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        onDisk("CREATE TRIGGER later AFTER INSERT ON nodes BEGIN UPDATE nodes SET json = replace(json, '\"changeSeq\":', '\"changeSeq\":9') WHERE id = NEW.id; END")
        server.renameAs(held, "after.txt")
        val fresh = server.file(folder, "fresh.txt", "2".toByteArray())
        vault.sync()
        assertEquals(listOf("before.txt"), vault.names(folder))
        assertNotNull(vault.nodes.key(vault.workspaceId, held))
        assertNotNull(vault.nodes.unread(vault.workspaceId, fresh))
        onDisk("DROP TRIGGER later")
        server.touch(held)
        server.touch(fresh)
        vault.sync()
        assertEquals(listOf("after.txt", "fresh.txt"), vault.names(folder))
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
}
