package com.hushos.app.data.drive

import android.app.Application
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.freshMirror
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import org.junit.After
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

/* The small pictures' own database (ThumbnailStore), and what is asked for and held of them. */
@RunWith(RobolectricTestRunner::class)
class ThumbnailStoreTest {
    private val context: Application = RuntimeEnvironment.getApplication()
    private val file get() = context.getDatabasePath(ThumbnailStore.NAME)
    private fun store() = ThumbnailStore.forAccount(context, Reservations.generation)
    private fun picture(bytes: Int = 1) = ByteArray(bytes) { 7 }

    @Before fun fresh() = freshMirror()
    @After fun close() = freshMirror()

    /* The database opened beside the app's, as nothing in the app does. */
    private fun <T> aside(body: (SQLiteDatabase) -> T): T = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use(body)

    /*
     * Past the limit, those not seen for longest go, and one drawn since stays however long ago it was fetched. Fails if the
     * file goes on growing, if everything goes, or if they go by when they were fetched.
     */
    @Test
    fun pastTheLimitThoseNotSeenForLongestGo() {
        ThumbnailStore.reopen(context, limit = 2_000_000)
        val store = store()
        for (n in 0 until 400) {
            store.keep("v$n", "w", picture(8_000))
            if (n >= 110 && n % 50 == 0) assertNotNull(store.sealed("v0"))
        }
        val left = (0 until 400).filter { store.sealed("v$it") != null }
        assertTrue("seen all along", 0 in left)
        assertTrue("not seen for longest", 1 !in left && 2 !in left)
        assertTrue("the last ones fetched", left.containsAll((300 until 400).toList()))
        assertTrue("${left.size} of 8,000 bytes in 2,000,000", left.size in 150..250)
        // What is said of a picture goes with it, or the limit counts what isn't there.
        aside { db ->
            for (table in listOf("kept", "sealed")) assertEquals(left.size.toLong(), android.database.DatabaseUtils.queryNumEntries(db, table))
        }
    }

    /* A picture on its way as the account leaves the phone. Fails if it is kept after, or the next account's is refused as well. */
    @Test
    fun nothingIsKeptAfterTheAccountLeft() {
        val before = store()
        before.keep("v", "w", picture())
        Reservations.wipe(context.filesDir)
        ThumbnailStore.shared(context).clear()
        assertNull(before.sealed("v"))
        assertTrue(runCatching { before.keep("v", "w", picture()) }.exceptionOrNull() is NotAuthenticated)
        store().keep("v", "w", picture())
        assertNotNull(store().sealed("v"))
    }

    /* Fails if signing out empties everything of the account's but its pictures. */
    @Test
    fun aSignOutTakesThemWithTheRest() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(context)
        store().keep("v", "w", picture())
        com.hushos.app.data.account.AccountStore.of(context).wipe()
        assertNull(store().sealed("v"))
    }

    /*
     * A family goes while the disk refuses a write. Fails if its pictures then stay for good, or if another drive's go with
     * them.
     */
    @Test
    fun aFamilyLetGoOfWhileTheDiskRefusedGoesAtTheNextWrite() {
        val store = store()
        store.keep("theirs", "family", picture())
        store.keep("mine", "own", picture())
        aside { it.execSQL("CREATE TRIGGER refuse BEFORE DELETE ON sealed BEGIN SELECT RAISE(FAIL, 'full'); END") }
        store.letGo(listOf("FAMILY"))
        assertNotNull(store.sealed("theirs"))
        aside { it.execSQL("DROP TRIGGER refuse") }
        store.keep("another", "own", picture())
        assertNull(store.sealed("theirs"))
        assertNotNull(store.sealed("mine"))
        assertNotNull(store.sealed("another"))
    }

    /* Fails if a sign-out leaves the pictures where the database can't be emptied, or if the next account can keep none. */
    @Test
    fun aSignOutTakesADatabaseThatCantBeEmptied() {
        store().keep("v", "w", picture())
        aside { it.execSQL("CREATE TRIGGER refuse BEFORE DELETE ON sealed BEGIN SELECT RAISE(FAIL, 'full'); END") }
        ThumbnailStore.shared(context).clear()
        assertFalse(file.exists())
        ThumbnailStore.reopen(context)
        store().keep("next", "w", picture())
        assertNull(store().sealed("v"))
        assertNotNull(store().sealed("next"))
    }

    /* A screen of rows asks at once. Fails if each is a request of its own, more than the server takes go in one, or a row gets another's. */
    @Test
    fun aScreensAddressesAreAskedForTogether() {
        val batches = CopyOnWriteArrayList<Int>()
        val addresses = ThumbnailAddresses(pauseMs = 300) { workspace, versions ->
            batches += versions.size
            if (workspace == "refused") throw Unreachable()
            versions.filter { it != "v7" }.associateWith { "at-$it" }
        }
        val pool = Executors.newFixedThreadPool(231)
        try {
            val refused = pool.submit<String?> { addresses.of("v1", "refused") }
            val got = (0 until 230).map { n -> pool.submit<String?> { addresses.of("v$n", "own") } }.map { it.get() }
            for (n in 0 until 230) assertEquals(if (n == 7) null else "at-v$n", got[n])
            assertTrue(runCatching { refused.get() }.exceptionOrNull()?.cause is Unreachable)
        } finally {
            pool.shutdownNow()
        }
        assertTrue("$batches", batches.max() <= 100 && batches.size <= 6)
    }

    /* Fails if what is held grows with the list, if one just asked for goes, or if they go one at every row. */
    @Test
    fun whatAListHoldsHasALimit() {
        val asked = LastAsked(100)
        val held = HashSet<String>()
        var cuts = 0
        for (n in 0 until 1_000) {
            asked.ask("$n"); asked.ask("3")
            held += "$n"
            asked.over().let { if (it.isNotEmpty()) cuts++; held -= it }
            assertTrue(held.size <= 101 && "$n" in held)
        }
        assertTrue(held.containsAll(listOf("3", "950", "999")) && "800" !in held && cuts < 50)
        held -= asked.allBut(2)
        assertEquals(setOf("3", "999"), held)
    }
}
