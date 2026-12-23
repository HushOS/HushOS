package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.drive.FamilyMirror.Committed
import com.hushos.client.Feed
import com.hushos.client.FeedAnswer
import com.hushos.client.FeedStep
import com.hushos.client.MirrorBatch
import com.hushos.client.MirrorRow
import com.hushos.client.MirrorState
import com.hushos.client.RowKind
import com.hushos.client.RowShape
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
 * The family folders' rows on the phone (FamilyMirror), as the shared feed drives them: what a page writes, what refuses it,
 * and what takes it away. How a feed reads them is tested in Rust.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyMirrorTest {
    private lateinit var context: Context
    private val folder = "aaaaaaaa-0000-4000-8000-000000000001"
    private val other = "aaaaaaaa-0000-4000-8000-000000000002"
    private val start = MirrorState(generation = 0uL, cursor = 0uL, whole = false, fillingFrom = null)

    @Before fun open() { context = RuntimeEnvironment.getApplication(); freshMirror() }
    @After fun close() = freshMirror()

    private fun mirror() = Mirror.forAccount(context, Reservations.generation)
    private fun rows() = FamilyMirror(mirror())
    private fun at(cursor: Int, whole: Boolean = true) = start.copy(cursor = cursor.toULong(), whole = whole)

    // `later` is a field this version doesn't know.
    private fun row(id: String, seq: Int, parent: String? = "top") = MirrorRow(
        RowShape(id, parent, if (parent == null) RowKind.FOLDER else RowKind.FILE, seq.toULong(), trashed = false, keyEpoch = 1uL),
        """{"id":"$id","workspaceId":"$folder","parentId":${parent?.let { "\"$it\"" }},"kind":"${if (parent == null) "folder" else "file"}","trashedAt":null,"updatedAt":"2026-12-23T09:00:0$seq.000Z","changeSeq":$seq,"keyEpoch":1,"later":{"é":[1]}}""",
    )
    private fun batch(expect: MirrorState, next: MirrorState, vararg rows: MirrorRow, deletes: List<String> = emptyList(), clear: Boolean = false) =
        MirrorBatch(expect, clear, rows.toList(), deletes, next)
    private fun FamilyMirror.fill(workspace: String = folder) =
        assertEquals(Committed.COMMITTED, commit(workspace, batch(start, at(2), row("top", 1, null), row("photo", 2)), letGoes(workspace)))

    /* What a feed gets back from the disk is what it wrote, a deleted folder's place included. Fails if a field is lost or cut on the way. */
    @Test
    fun aFeedReadsBackWhatItWrote() {
        val rows = rows()
        rows.fill()
        val gone = MirrorRow(RowShape("photo", null, RowKind.GONE, 3uL, trashed = false, keyEpoch = 0uL), null)
        assertEquals(Committed.COMMITTED, rows.commit(folder, batch(at(2), at(3).copy(fillingFrom = 9uL), gone), rows.letGoes(folder)))
        val (state, shapes) = rows().shapes(folder)
        assertEquals(at(3).copy(fillingFrom = 9uL), state)
        assertEquals(setOf(row("top", 1, null).shape, gone.shape), shapes.toSet())
        assertEquals(mapOf("top" to (1uL to row("top", 1, null).body)), rows.bodies(folder, listOf("top", "photo", "nowhere")))
        Feed(folder).use { feed ->
            assertEquals(FeedStep.ReadState, feed.begin())
            assertEquals(FeedStep.ReadRows, feed.answer(FeedAnswer.State(state.copy(fillingFrom = null))))
        }
    }

    /* Two vaults pull the same folder: the one that asked from an older place writes nothing over the other's rows. */
    @Test
    fun aBatchThatExpectsAnotherPlaceIsRefused() {
        val rows = rows()
        rows.fill()
        val late = batch(start, at(1), row("photo", 1), clear = true)
        assertEquals(Committed.MOVED, rows.commit(folder, late, rows.letGoes(folder)))
        assertEquals(at(2) to 2, rows.shapes(folder).let { (state, shapes) -> state to shapes.size })
    }

    /*
     * A family is let go of while a page of one of its folders is on its way, and the app starts again before it lands: the
     * page isn't kept, and only that folder's rows and pictures went. Fails if the count goes with the rows, if it is
     * asked outside the write, or if a let-go takes another folder's.
     */
    @Test
    fun nothingAskedForBeforeALetGoIsKeptAfterIt() {
        val rows = rows()
        rows.fill()
        rows.fill(other)
        val pictures = mirror()
        pictures.putThumbnail("theirs", folder, byteArrayOf(1))
        pictures.putThumbnail("others", other, byteArrayOf(1))
        val asked = rows.letGoes(folder)
        rows.letGo(listOf(folder.uppercase()))
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        val again = rows()
        assertEquals(Committed.LET_GO, again.commit(folder, batch(start, at(2), row("photo", 2)), asked))
        assertEquals(start to emptyList<RowShape>(), again.shapes(folder))
        assertNull(mirror().thumbnail("theirs"))
        assertEquals(listOf(other), again.workspaces())
        assertNotNull(mirror().thumbnail("others"))
        again.fill()
        assertEquals("a family joined again fills it anew", 2, again.shapes(folder).second.size)
    }

    /*
     * Only rows a check read to the end of the feed are marked for the next launch. Fails if a page that landed after leaves
     * the mark, if rows halfway through a pull take it, or if a folder let go of meanwhile does.
     */
    @Test
    fun aPageTakesTheConfirmedMarkWithIt() {
        val rows = rows()
        rows.fill()
        assertFalse(rows.confirmed(folder))
        assertTrue(rows.confirm(folder, at(2), rows.letGoes(folder)))
        assertTrue(rows().confirmed(folder))
        rows.commit(folder, batch(at(2), at(3, whole = false), row("new", 3)), rows.letGoes(folder))
        assertFalse("a page nobody confirmed", rows.confirmed(folder))
        assertFalse("halfway", rows.confirm(folder, at(3, whole = false), rows.letGoes(folder)))
        rows.commit(folder, batch(at(3, whole = false), at(4)), rows.letGoes(folder))
        assertFalse("the end of an earlier pull", rows.confirm(folder, at(2), rows.letGoes(folder)))
        assertFalse(rows.confirmed(folder))
        val before = rows.letGoes(folder)
        rows.letGo(listOf(folder))
        rows.fill()
        assertFalse("a check from before it was let go of", rows.confirm(folder, at(2), before))
        assertFalse(rows.confirmed(folder))
    }

    /* A batch with a number this phone can't keep is refused whole. Fails if part of it lands, or if the number is cut short. */
    @Test
    fun aNumberPastWhatThePhoneKeepsLeavesTheRowsAsTheyWere() {
        val rows = rows()
        rows.fill()
        assertThrows(IllegalStateException::class.java) {
            rows.commit(folder, batch(at(2), at(3).copy(cursor = ULong.MAX_VALUE), row("new", 3), deletes = listOf("photo")), rows.letGoes(folder))
        }
        assertEquals(at(2) to setOf("top", "photo"), rows.shapes(folder).let { (state, shapes) -> state to shapes.map { it.id }.toSet() })
    }

    /*
     * The account leaves the phone: signed out, removed from here or deleted (one wipe), or another account signs in. Nothing
     * of a family is left in any table of the file, and a page still on its way is refused. Fails if a table is forgotten.
     */
    @Test
    fun everyWayAnAccountLeavesEmptiesEveryTable() {
        val account = UUID.randomUUID().toString()
        val ways = mapOf<String, (AccountStore) -> Unit>(
            "a sign-out, a removal, a deleted account" to { it.wipe() },
            "another account signs in" to { it.claim(UUID.randomUUID().toString()) },
        )
        for ((way, leave) in ways) {
            val store = AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { Mirror.shared(context).clear() }
            store.adopt(account)
            val rows = rows()
            rows.letGo(listOf(other))
            rows.fill()
            rows.confirm(folder, at(2), rows.letGoes(folder))
            mirror().putThumbnail("theirs", folder, byteArrayOf(1))
            leave(store)
            assertThrows(way, NotAuthenticated::class.java) { rows.commit(folder, batch(start, at(2), row("photo", 2)), 0) }
            context.openOrCreateDatabase("mirror.db", Context.MODE_PRIVATE, null).use { db ->
                val tables = db.rawQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'android_metadata'", null)
                    .use { found -> generateSequence { if (found.moveToNext()) found.getString(0) else null }.toList() }
                assertTrue("$tables", tables.containsAll(FamilyMirror.TABLES))
                for (table in tables) assertEquals("$way: $table", 0L, android.database.DatabaseUtils.queryNumEntries(db, table))
            }
            store.wipe()
        }
    }
}
