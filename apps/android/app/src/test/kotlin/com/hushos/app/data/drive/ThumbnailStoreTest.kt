package com.hushos.app.data.drive

import android.app.Application
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.freshMirror
import java.io.File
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
     * A family goes while the disk refuses a write. Fails if the let-go says its pictures are gone, if they aren't once it is
     * tried again, or if another drive's go with them.
     */
    @Test
    fun aFamilyLetGoOfWhileTheDiskRefusedIsOwed() {
        val store = store()
        store.keep("theirs", "family", picture())
        store.keep("mine", "own", picture())
        aside { it.execSQL("CREATE TRIGGER refuse BEFORE DELETE ON sealed BEGIN SELECT RAISE(FAIL, 'full'); END") }
        assertFalse(store.letGo(listOf("FAMILY")))
        assertNotNull(store.sealed("theirs"))
        aside { it.execSQL("DROP TRIGGER refuse") }
        assertTrue(store.letGo(listOf("FAMILY")))
        assertNull(store.sealed("theirs"))
        assertNotNull(store.sealed("mine"))
    }

    /* The last account's family ends late, after the next one signed in. Fails if the next account's pictures of it go, then or at its next write. */
    @Test
    fun aLetGoFromBeforeASignOutTakesNothingOfTheNextAccounts() {
        val before = store()
        Reservations.wipe(context.filesDir)
        ThumbnailStore.shared(context).clear()
        val next = store()
        next.keep("v", "family", picture())
        before.letGo(listOf("family"))
        next.keep("another", "own", picture())
        assertNotNull(next.sealed("v"))
    }

    /* The disk doesn't open the store. Fails if a picture asked for before a sign-out is then handed on after it (Vault.thumbnail). */
    @Test
    fun aSignOutIsHeardWithNoStoreEither() {
        ThumbnailStore.reopen(context)
        context.deleteDatabase(ThumbnailStore.NAME)
        assertTrue(file.mkdirs())
        try {
            val before = store()
            before.keep("v", "w", picture())
            Reservations.wipe(context.filesDir)
            assertTrue(runCatching { before.keep("v", "w", picture()) }.exceptionOrNull() is NotAuthenticated)
        } finally {
            file.delete()
        }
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
            val landed = asked.land("$n")
            assertTrue(landed.wanted)
            if (landed.gone.isNotEmpty()) cuts++
            held -= landed.gone
            held += "$n"
            assertTrue(held.size <= 101)
        }
        assertTrue(held.containsAll(listOf("3", "950", "999")) && "800" !in held && cuts < 50)
        held -= asked.allBut(2)
        assertEquals(setOf("3", "999"), held)
    }

    /*
     * A long list scrolled faster than its pictures come: all are asked for before the first is there. Fails if one that was let
     * go of on its way is held all the same, which nothing ever lets go of again.
     */
    @Test
    fun whatLandsLateIsHeldOnlyWhileItIsWanted() {
        val asked = LastAsked(400)
        val held = HashSet<String>()
        for (n in 0 until 1_500) asked.ask("$n")
        for (n in 0 until 1_500) {
            val landed = asked.land("$n")
            held -= landed.gone
            if (landed.wanted) held += "$n"
        }
        assertEquals((1_200 until 1_500).map { "$it" }.toSet(), held)
        held -= asked.allBut(100)
        assertEquals((1_400 until 1_500).map { "$it" }.toSet(), held)
    }

    /*
     * What is drawn asks again each time some were let go of, so a full screen of tiles on a large display must fit. Fails if
     * that goes on without end: let go of, asked for again, others let go of.
     */
    @Test
    fun aFullScreenComesToRest() {
        val asked = LastAsked()
        val screen = (4_300 until 4_950).map { "$it" }
        for (n in 0 until 5_000) { asked.ask("$n"); asked.land("$n") }
        fun rounds() = (1..10).firstOrNull { screen.forEach(asked::ask); screen.all { asked.land(it).gone.isEmpty() } }
        assertTrue((rounds() ?: Int.MAX_VALUE) <= 2)
        asked.allBut(100)
        assertTrue((rounds() ?: Int.MAX_VALUE) <= 2)
    }

    /* The bytes of `text` in the database at `path` or in a file beside it. */
    private fun left(path: String, text: String) = File(path).parentFile!!.listFiles()!!.any { it.name.startsWith(File(path).name) && text in it.readText(Charsets.ISO_8859_1) }

    /* Fails if a sign-out is done while the account's sealed pictures or rows are still in a file beside the database. */
    @Test
    fun aSignOutLeavesNothingBesideTheFiles() {
        store().keep("v", "w", "sealed-picture".toByteArray() + picture(8_000))
        Mirror.shared(context).putDocument("tags", "the-accounts-own")
        assertTrue(left(file.path, "sealed-picture") && left(mirrorFile.path, "the-accounts-own"))
        ThumbnailStore.shared(context).clear()
        Mirror.shared(context).clear()
        assertFalse(left(file.path, "sealed-picture"))
        assertFalse(left(mirrorFile.path, "the-accounts-own"))
    }

    /* A list is still reading as the account leaves, which holds the log back. Fails if the pictures' bytes stay in it. */
    @Test
    fun aSignOutDuringAReadLeavesNothingEither() {
        store().keep("v", "w", "sealed-picture".toByteArray() + picture(8_000))
        aside { reader ->
            reader.rawQuery("SELECT count(*) FROM kept", null).use { it.moveToFirst() }
            // A transaction that only reads: Android's own begin takes the write lock.
            reader.execSQL("SAVEPOINT reading")
            reader.rawQuery("SELECT * FROM kept", null).use { it.moveToFirst() }
            ThumbnailStore.shared(context).clear()
            assertFalse(left(file.path, "sealed-picture"))
            reader.execSQL("RELEASE reading")
        }
    }

    private val mirrorFile get() = context.getDatabasePath("mirror.db")

    /* The mirror as the version before this store left it, with some 6 MB of small pictures in it. */
    private fun withOldPictures() {
        Mirror.shared(context).putDocument("tags", "{}")
        freshHandles()
        SQLiteDatabase.openDatabase(mirrorFile.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.execSQL("CREATE TABLE thumbnails (version_id TEXT PRIMARY KEY, bytes BLOB NOT NULL)")
            for (n in 0 until 450) db.execSQL("INSERT INTO thumbnails VALUES (?, ?)", arrayOf<Any>("v$n", "sealed-picture".toByteArray() + ByteArray(14_000) { 1 }))
        }
    }

    /* As the next start finds the file: no handle of this one's left. */
    private fun freshHandles() = Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)

    private fun oldPictures(): Long? = Mirror.shared(context).readableDatabase.let { db ->
        runCatching { android.database.DatabaseUtils.queryNumEntries(db, "thumbnails") }.getOrNull()
    }

    /*
     * The old small pictures go behind the first screen and not as the mirror opens, which a screen or the Files provider waits
     * for. Fails if opening takes them, if they stay, or if anything else goes.
     */
    @Test
    fun theOldSmallPicturesGoBehindTheFirstScreen() {
        withOldPictures()
        assertEquals(450L, oldPictures())
        Mirror.shared(context).dropOldPictures()
        assertNull(oldPictures())
        assertEquals("{}", Mirror.shared(context).document("tags"))
    }

    /* A family's end before they went: nothing says which are its. Fails if they stay. */
    @Test
    fun aFamilysEndTakesTheOldSmallPictures() {
        withOldPictures()
        FamilyMirror(Mirror.shared(context)).letGo(listOf("family"))
        assertNull(oldPictures())
        assertEquals("{}", Mirror.shared(context).document("tags"))
    }

    /* A sign-out before they went. Fails if the account's sealed pictures stay on the phone, in the file's free room too. */
    @Test
    fun aSignOutTakesTheOldSmallPictures() {
        withOldPictures()
        assertTrue("sealed-picture" in mirrorFile.readText(Charsets.ISO_8859_1))
        Mirror.shared(context).clear()
        assertNull(oldPictures())
        assertFalse("sealed-picture" in mirrorFile.readText(Charsets.ISO_8859_1))
    }
}
