package com.hushos.app.data.families

import com.hushos.app.data.drive.ApiError
import com.hushos.core.FamilySharesChecked
import com.hushos.core.FamilySharesMark
import com.hushos.core.FamilySharesView
import com.hushos.core.FamilyListEntry
import com.hushos.core.SeenList
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * A family folder's list of shares as this phone updates it (docs/family-sharing-design.md 3; the web's family-shares
 * write with its three-way merge): the digest of a share made here goes on, an ended one comes off, and another device's
 * write between this one's read and its compare-and-swap is read again and kept. The server here keeps the document's
 * version as the real one does; its check and signature stand in for the core's (their crypto is the core's own tests').
 */
/* A digest's entry: the item and recipient it is for, as the test named them (each digest its own pair by default). */
private val given = HashMap<String, FamilyListEntry>()
private fun entry(digest: String) = given[digest] ?: FamilyListEntry(digest, "node-$digest", "user-$digest")

class FamilySharesListTest {
    /* A folder's served list: `version` and the digests it holds, written only over the version a writer read. */
    private class Folder(var version: Int = 0, listed: List<String> = emptyList()) : FamilySharesDoc {
        /* The version each was listed at: as the core keeps it, an entry as it was read keeps its own, any other is new. */
        val at = HashMap<String, Int>()
        var digests: List<String> = emptyList()
            set(value) {
                at.keys.retainAll(value.toSet())
                value.forEach { at.getOrPut(it) { version } }
                field = value
            }
        init { digests = listed }
        /* The records the server serves as live (null: no whole answer), what each look asked for, and what happens as it answers. */
        var live: Set<String>? = null
        val asked = ArrayList<List<String>>()
        var whileAsked: (() -> Unit)? = null
        fun served(entries: List<FamilyListEntry>): Set<String>? {
            asked.add(entries.map { it.digest })
            whileAsked?.also { whileAsked = null }?.invoke()
            return live
        }
        /* What happens as the next list is read; and whether the next write lands unheard. */
        var whileRead: (() -> Unit)? = null
        var loseAnswer = false
        val writes = ArrayList<Pair<Int, List<String>>>()
        /* Run before a write is judged: another device's write landing first. */
        var before: (() -> Unit)? = null
        var checked = 0
        /* What the next checks refuse with, oldest first; and what each repair asked answers (none left: false). */
        val refusals = ArrayDeque<String>()
        val repairAnswers = ArrayDeque<Boolean>()
        var repairsAsked = 0
        /* What each stored repair leaves off. */
        var left = emptyList<LeftOff>()
        override fun repair(document: String, version: Int, owed: List<com.hushos.core.FamilyEnd>): List<LeftOff>? { repairsAsked++; return if (repairAnswers.removeFirstOrNull() == true) left else null }

        override fun read(): Pair<String, Int>? {
            whileRead?.also { whileRead = null }?.invoke()
            return if (version == 0) null else JSONObject().put("digests", JSONArray(digests)).toString() to version
        }
        override fun open(version: Int, envelope: String) = envelope
        override fun check(document: String?, number: ULong?, mark: FamilySharesMark?): FamilySharesChecked {
            checked++
            refusals.removeFirstOrNull()?.let { throw com.hushos.core.CoreException.Input(it) }
            val listed = document?.let { JSONObject(it).getJSONArray("digests") }?.let { a -> (0 until a.length()).map(a::getString) }
            return FamilySharesChecked(listed?.let { FamilySharesView(version.toULong(), it.map { digest -> entry(digest).copy(addedAt = at.getValue(digest).toULong()) }, "d$version") },
                FamilySharesMark(listOf(SeenList(1uL, version.toULong(), "d$version"))))
        }
        /* The mark a signature hands back: what this writer will have seen once its write lands (listed records included). */
        override fun sign(current: String?, number: ULong?, entries: List<FamilyListEntry>, mark: FamilySharesMark?): com.hushos.core.FamilySharesSigned {
            val digests = entries.map { it.digest }
            // Each entry as this fake lists it: a digest for its own item and recipient, unless the test gave it another's.
            entries.forEach { given[it.digest] = it.copy(addedAt = 0uL) }
            signing = entries.size
            kept = entries.filter { it.addedAt > 0uL && at[it.digest] == it.addedAt.toInt() }.map { it.digest }.toSet()
            return com.hushos.core.FamilySharesSigned(JSONObject().put("digests", JSONArray(digests)).toString(),
                FamilySharesMark(listOf(SeenList(1uL, (version + 1).toULong(), "signed", digests))))
        }
        private var kept = emptySet<String>()
        var signing = 0
        override fun seal(version: Int, document: String) = document to 1L
        override fun put(base: Int, envelope: String, keyVersion: Long) {
            before?.invoke()
            if (base != version) throw ApiError(409, "stale", "stale")
            val digests = JSONObject(envelope).getJSONArray("digests").let { a -> (0 until a.length()).map(a::getString) }
            version = base + 1
            at.keys.retainAll(kept)
            this.digests = digests
            writes.add(base to digests)
            if (loseAnswer) { loseAnswer = false; throw com.hushos.app.data.drive.Unreachable() }
        }
    }

    private val home = java.nio.file.Files.createTempDirectory("family-list").toFile()
    private val store = FamilySharesStore(home)
    @org.junit.After fun cleared() { home.deleteRecursively(); given.clear() }
    private val mark: FamilySharesMark? get() = store.read(markUser, markFolder).mark
    private val owed: FamilyOwed get() = store.read(markUser, markFolder).owed
    private fun owe(more: FamilyOwed) = store.pend(markUser, markFolder) { FamilyOwed(it.ends + more.ends, it.looks + more.looks) }
    private fun list(folder: Folder, tell: (List<LeftOff>, Set<String>) -> Unit = { _, _ -> }) =
        FamilyList(store, markUser, markFolder, doc = { folder }, served = folder::served, tell = tell)
    /* A share (`add`), made on the server first, or what an end takes off the pair of `remove` as the list stands. */
    private fun update(folder: Folder, add: String? = null, remove: String? = null) {
        if (add != null) {
            folder.live = folder.live.orEmpty() + folder.digests + add
            share(folder, add)
        } else list(folder).update(store.owe(markUser, markFolder, FamilyOwed(listOf(endFor(Grant.of(entry(remove!!)))))))
    }
    /* One the server made, with nothing said of whether it serves it. */
    private fun share(folder: Folder, digest: String) = list(folder).update(store.made(markUser, markFolder, entry(digest), before = 0uL))

    /* A share made here goes on the list, written over the version read; ended, it comes off. Fails if either write is lost. */
    @Test
    fun aShareMadeGoesOnTheListAndComesOffWhenEnded() {
        val folder = Folder()
        update(folder, add = "share-a")
        assertEquals(listOf(0 to listOf("share-a")), folder.writes)
        update(folder, add = "share-b")
        assertEquals(setOf("share-a", "share-b"), folder.digests.toSet())
        update(folder, remove = "share-a")
        assertEquals(listOf("share-b"), folder.digests)
        assertEquals(3, folder.version)
        // The mark the last landed write's signature handed back is kept.
        assertEquals(3uL, mark!!.seen.single().listVersion)
    }

    /* Nothing to change (not listed to remove): no write, no new version, and nothing owed. */
    @Test
    fun aListThatAlreadySaysSoIsNotWritten() {
        val folder = Folder(version = 4, listed = listOf("share-a"))
        update(folder, remove = "share-z")
        assertTrue(owed.isEmpty)
        assertTrue(folder.writes.isEmpty())
        assertEquals(4, folder.version)
    }

    /*
     * Another device adds its own share between this phone's read and its write: the server refuses this one (stale), it
     * reads again and adds over theirs. Fails if the retry writes its first read's list over theirs, dropping their share
     * (which a later key change would then end), or gives up on the first stale.
     */
    @Test
    fun aStaleWriteIsReadAgainAndKeepsTheOtherDevicesShare() {
        val folder = Folder(version = 1, listed = listOf("old"))
        var raced = false
        folder.before = {
            if (!raced) {
                raced = true
                folder.version = 2
                folder.digests = listOf("old", "theirs")
            }
        }
        update(folder, add = "mine")
        assertEquals(setOf("old", "theirs", "mine"), folder.digests.toSet())
        assertEquals(3, folder.version)
        assertEquals(listOf(2 to folder.digests), folder.writes)
        // Read and checked twice: once for each version met.
        assertEquals(2, folder.checked)
    }

    /* Ending one while another device removed something else: their removal stays, and so does the rest. */
    @Test
    fun aStaleRemovalKeepsTheOtherDevicesRemoval() {
        val folder = Folder(version = 1, listed = listOf("a", "b", "c"))
        var raced = false
        folder.before = { if (!raced) { raced = true; folder.version = 2; folder.digests = listOf("a", "c") } }
        update(folder, remove = "a")
        assertEquals(listOf("c"), folder.digests)
    }

    /* A list that keeps moving is given up after three tries, said, never written over blindly. */
    @Test
    fun aListThatKeepsMovingIsGivenUpAfterThreeTries() {
        val folder = Folder(version = 1, listed = listOf("a"))
        folder.before = { folder.version++ }
        val error = assertThrows(ApiError::class.java) { update(folder, add = "mine") }
        assertEquals(409, error.status)
        assertFalse("mine" in folder.digests)
    }

    /*
     * Keys that moved on (409 `key-changed`) are no stale base to merge over: thrown after the one write, for the caller to
     * catch up with the family first. Fails if it is retried as if another device had written.
     */
    @Test
    fun aKeyChangeIsNotMergedOverAsAStaleWrite() {
        val folder = Folder()
        var tries = 0
        folder.before = { tries++; throw ApiError(409, "key-changed", "key-changed") }
        assertTrue(keysMoved(assertThrows(ApiError::class.java) { update(folder, add = "mine") }))
        assertEquals(1, tries)
    }

    /* A server error that isn't stale is never retried as one. */
    @Test
    fun anotherRefusalIsNotRetried() {
        val folder = Folder()
        var tries = 0
        folder.before = { tries++; throw ApiError(403, "forbidden", "forbidden") }
        assertThrows(ApiError::class.java) { update(folder, add = "mine") }
        assertEquals(1, tries)
    }

    /*
     * The mark a signature hands back is kept only once its write landed: a write the server refused leaves the mark of the
     * list read. Fails if the signed mark is kept before the PUT (a refused write would then pass for one seen).
     */
    @Test
    fun theSignedMarkIsKeptOnlyOnceTheWriteLanded() {
        val folder = Folder(version = 2, listed = listOf("a"))
        folder.before = { throw ApiError(403, "forbidden", "forbidden") }
        assertThrows(ApiError::class.java) { update(folder, add = "mine") }
        assertEquals("the read's mark, not the signature's", "d2", mark!!.seen.single().digest)
        folder.before = null
        update(folder, add = "mine")
        assertEquals("signed", mark!!.seen.single().digest)
        assertEquals(listOf("a", "mine"), mark!!.seen.single().records)
    }

    /* Removals owed from earlier ends go with any write, and a digest shared again is never also removed. */
    @Test
    fun owedRemovalsGoWithTheNextWriteAndASharedAgainDigestStays() {
        val folder = Folder(version = 1, listed = listOf("a", "b", "c"))
        owe(FamilyOwed(listOf("a", "b").map { endFor(Grant.of(entry(it))) }))
        update(folder, add = "b")
        assertEquals(setOf("b", "c"), folder.digests.toSet())
    }

    /*
     * A new role's record replaces the entry for the same item and recipient in the same edit, and an end takes off every
     * entry for them, whatever record it was handed: a list never names a grant twice, and an older record can't keep the
     * current one listed. Fails if the old entry stays beside the new, or an end only takes off the digest it was given.
     */
    @Test
    fun aGrantsEntryIsReplacedByItsNewRecordAndAnEndTakesOffEveryEntryForIt() {
        given["editor"] = FamilyListEntry("editor", "file", "grace")
        given["viewer"] = FamilyListEntry("viewer", "file", "grace")
        given["other"] = FamilyListEntry("other", "file", "sam")
        val folder = Folder(version = 1, listed = listOf("editor", "other"))
        folder.live = setOf("other", "viewer")
        share(folder, "viewer")
        assertEquals(listOf("other", "viewer"), folder.digests)
        // A list another writer left naming the pair twice: both go with the end.
        folder.digests = listOf("editor", "viewer", "other")
        update(folder, remove = "viewer")
        assertEquals(listOf("other"), folder.digests)
    }

    private val pair = Grant("file", "grace")
    private fun forPair(vararg digests: String) = digests.forEach { given[it] = FamilyListEntry(it, pair.nodeId, pair.grantee) }
    private fun look(except: String? = null) = FamilyLook(pair, except)
    private fun paying(vararg looks: FamilyLook) = FamilyListChange(looks = looks.toList())

    /*
     * An end takes off what the list held for its pair when it was first read, whatever becomes of the write: one another device
     * lists meanwhile, or after a write whose answer was lost, is a share made since. Fails if a later try, or the next check,
     * takes the newer one off.
     */
    @Test
    fun aShareListedAfterTheEndWasReadStays() {
        forPair("old", "new")
        val folder = Folder(version = 1, listed = listOf("old"))
        folder.before = { folder.before = null; folder.version = 2; folder.digests = listOf("old", "new") }
        update(folder, remove = "old")
        assertEquals(listOf("new"), folder.digests)
        folder.loseAnswer = true
        assertThrows(com.hushos.app.data.drive.Unreachable::class.java) { update(folder, remove = "new") }
        folder.version++
        folder.digests = listOf("new")
        list(folder).update(FamilyListChange())
        assertEquals(listOf("new"), folder.digests)
        assertTrue(owed.isEmpty)
    }

    /*
     * What the server doesn't serve as live comes off after the edit, and what it serves stays, as does one shared here again
     * while it was asked. One owed since before says nothing of it. Fails if an ended share stays listed, or a live one goes.
     */
    @Test
    fun whatTheServerDoesntServeComesOffAfterTheEdit() {
        forPair("late", "live")
        val folder = Folder(version = 1, listed = listOf("late", "live"))
        folder.live = setOf("live")
        list(folder).update(paying(look()))
        assertEquals(listOf("live"), folder.digests)
        assertTrue(owed.isEmpty)
        folder.live = emptySet()
        folder.whileAsked = { owe(FamilyOwed(looks = listOf(look(except = "live")))) }
        runCatching { list(folder).update(paying(look())) }
        assertEquals(listOf("live"), folder.digests)
        assertTrue(owed.ends.isEmpty())
        assertTrue(owed.looks.any { it.except == "live" })
        list(folder).update(paying(look()))
        assertEquals(emptyList<String>(), folder.digests)
    }

    /* A share ended elsewhere before it was listed here comes off again. Fails if the next edit lists it once more. */
    @Test
    fun aShareEndedBeforeItWasListedComesOff() {
        forPair("a")
        val folder = Folder()
        folder.live = emptySet()
        share(folder, "a")
        assertEquals(emptyList<String>(), folder.digests)
        assertTrue(owed.isEmpty)
    }

    /*
     * With no whole answer nothing more comes off, a share is listed all the same, an end isn't finished, and its look, tried
     * again however often, stays the one it was. Fails if no answer is taken for none live, or every try leaves another look.
     */
    @Test
    fun withoutAWholeAnswerNothingMoreComesOff() {
        forPair("a")
        val folder = Folder()
        folder.live = null
        share(folder, "a")
        assertEquals(listOf("a"), folder.digests)
        val left = owed.looks.single()
        repeat(2) { assertThrows(ApiError::class.java) { list(folder).update(paying(left)) } }
        folder.refusals.addAll(listOf("unreadable", "unreadable"))
        repeat(2) { assertThrows(com.hushos.core.CoreException::class.java) { list(folder).update(paying(left)) } }
        assertEquals(listOf("a"), folder.digests)
        assertEquals(listOf(left), owed.looks)
    }

    /* An edit asks about its own pair alone. Fails if a share waits for the looks other items are owed, or settles them unasked. */
    @Test
    fun anEditPaysItsOwnLookAlone() {
        val folder = Folder(version = 1, listed = listOf("x"))
        val other = FamilyLook(Grant.of(entry("x")))
        owe(FamilyOwed(looks = listOf(other)))
        update(folder, add = "a")
        assertEquals(listOf(listOf("a")), folder.asked)
        assertEquals(listOf(other), owed.looks)
    }

    /*
     * What is owed as it is kept once the list was read has the say: one that came to be owed meanwhile waits for the next edit,
     * and one whose record was shared again since doesn't take it off. Fails if either goes by what was read before.
     */
    @Test
    fun whatIsKeptOfAnEndHasTheSay() {
        forPair("a")
        val folder = Folder(version = 1, listed = listOf("a"))
        folder.whileRead = { owe(FamilyOwed(listOf(endFor(pair)))) }
        list(folder).update(FamilyListChange())
        assertEquals(listOf(endFor(pair)), owed.ends)
        folder.whileRead = { store.pend(markUser, markFolder) { FamilyOwed(listOf(endFor(pair, except = "a"))) } }
        list(folder).update(FamilyListChange())
        assertEquals(listOf("a"), folder.digests)
    }

    /*
     * With no room to keep how far an owed end goes, nothing is sent, and it stays owed until there is. Fails if the list is
     * written all the same: with its answer lost, the end, still open, would take off a share listed after it.
     */
    @Test
    fun nothingIsSentUntilHowFarAnEndGoesIsKept() {
        forPair("a")
        val folder = Folder(version = 1, listed = listOf("a"))
        val open = endFor(pair)
        owe(FamilyOwed(listOf(open)))
        // The storage fills up once the mark of the list read is kept.
        val inTheWay = java.io.File(home, "${markUser}_$markFolder.shares.next")
        var asked = 0
        val full = FamilySharesStore(home) { if (++asked == 2) assertTrue(inTheWay.mkdir()); true }
        assertThrows(java.io.IOException::class.java) { FamilyList(full, markUser, markFolder, doc = { folder }, served = folder::served).update(FamilyListChange()) }
        assertEquals(emptyList<Any>(), folder.writes)
        assertEquals(listOf(open), owed.ends)
        assertTrue(inTheWay.delete())
        list(folder).update(FamilyListChange())
        assertEquals(emptyList<String>(), folder.digests)
        assertTrue(owed.isEmpty)
    }

    /*
     * A share's look is owed as its list is sent, and one owed before that doesn't stand for it. Fails if nothing is left to
     * look again.
     */
    @Test
    fun aShareOwesItsLookAsItsListIsSent() {
        forPair("a")
        val folder = Folder()
        folder.live = setOf("a")
        var earlier = emptyList<FamilyLook>()
        folder.whileRead = { earlier = owed.looks }
        var sent = emptyList<FamilyLook>()
        folder.before = {
            store.pend(markUser, markFolder) { it.copy(looks = it.looks - earlier.toSet()) }
            sent = owed.looks
        }
        share(folder, "a")
        assertEquals(listOf("a"), earlier.map { it.except })
        assertEquals(listOf("a"), sent.map { it.except })
        assertTrue(owed.isEmpty)
    }

    /* A look owed for a list is paid by that list or a later one, never by one before it. Fails if the list as it was pays it. */
    @Test
    fun aLookWaitsForTheListItIsOwedFor() {
        forPair("a")
        val folder = Folder()
        folder.live = emptySet()
        folder.before = { folder.before = null; throw com.hushos.app.data.drive.Unreachable() }
        assertThrows(com.hushos.app.data.drive.Unreachable::class.java) { share(folder, "a") }
        repeat(2) { runCatching { list(folder).update(paying(*owed.looks.toTypedArray())) } }
        assertEquals(1, owed.looks.size)
        assertFalse(owed.isDue)
        folder.version = 1
        folder.digests = listOf("a")
        list(folder).update(paying(*owed.looks.toTypedArray()))
        assertEquals(emptyList<String>(), folder.digests)
        assertTrue(owed.isEmpty)
    }

    /*
     * A look read before it was owed for a later list leaves that one as it is, one of it, with no answer and with a whole one.
     * Fails if it is owed as it was read again, for an earlier list to pay, or settles the later one.
     */
    @Test
    fun aLookNeverGoesBackToAnEarlierList() {
        forPair("a")
        for (live in listOf(null, setOf("a"))) {
            val folder = Folder(version = 1, listed = listOf("a"))
            folder.live = live
            val read = look()
            val later = read.copy(from = 7)
            folder.whileAsked = { store.pend(markUser, markFolder) { FamilyOwed(looks = listOf(later)) } }
            runCatching { list(folder).update(paying(read)) }
            assertEquals(listOf(later), owed.looks)
        }
    }

    /*
     * A new role on a list with no room for both: the old one is looked at first, and stays where it was shared here again
     * meanwhile. Fails if the write is refused as too long, or a live share goes for it.
     */
    @Test
    fun aNewRoleFitsOnAFullList() {
        forPair("viewer", "editor")
        val folder = Folder(version = 1, listed = listOf("viewer") + (1 until FamilyList.MAX_LISTED).map { "d$it" })
        folder.live = setOf("editor")
        val sizes = ArrayList<Int>()
        folder.before = { sizes.add(folder.signing) }
        share(folder, "editor")
        assertEquals(listOf(FamilyList.MAX_LISTED), sizes)
        assertTrue("editor" in folder.digests && "viewer" !in folder.digests)
        folder.live = setOf("viewer")
        folder.whileAsked = { owe(FamilyOwed(looks = listOf(look(except = "editor")))); folder.live = setOf("viewer", "editor") }
        share(folder, "viewer")
        assertTrue("editor" in folder.digests)
    }

    /*
     * What this phone keeps of a folder's list survives a relaunch whole: the mark's records (which a removal's key change
     * checks a removed person's shares against), the records it made, and the removals it still owes. Fails if any is
     * dropped on the way to disk.
     */
    @Test
    fun theStoreKeepsTheWholeMarkAndOwedRemovals() {
        val folder = java.nio.file.Files.createTempDirectory("family-shares").toFile()
        try {
            val store = FamilySharesStore(folder)
            val user = "0a0a0a0a-0000-4000-8000-000000000001"
            val ws = "0b0b0b0b-0000-4000-8000-000000000002"
            val kept = FamilySharesMark(listOf(SeenList(3uL, 4uL, "d4", listOf("r1", "r2")), SeenList(5uL, 6uL, "d6", null)))
            kept.seen.forEach { store.keepSeen(user, ws, it) }
            val ends = listOf(endFor(Grant("n", "sam")), endFor(Grant("n", "ana"), addedAt = 7uL, except = "e"), endFor(Grant("n", "link:l"), digest = "d"))
            val looks = listOf(FamilyLook(Grant("n", "sam")), FamilyLook(Grant("n", "ana"), "e", from = 7), FamilyLook(Grant("n", "ana"), sent = 9), FamilyLook(Grant("n", "ana"), from = 7, sent = 9))
            store.pend(user, ws) { FamilyOwed(ends, looks) }
            val again = FamilySharesStore(folder).read(user, ws)
            assertEquals(kept, again.mark)
            assertEquals(FamilyOwed(ends, looks), again.owed)
            assertEquals(listOf(ws), store.owing(user))
            store.pend(user, ws) { it.copy(ends = emptyList()) }
            assertEquals("a look alone", listOf(ws), store.owing(user))
            store.pend(user, ws) { FamilyOwed() }
            assertTrue(store.owing(user).isEmpty())
            // As an earlier release kept every one: the whole pair. One that doesn't read is never taken for one that names less.
            val file = folder.listFiles()!!.single { it.name.endsWith(".shares") }
            file.writeText(JSONObject(file.readText()).put("pending", JSONArray(listOf("n|sam", "n|sam|x|d|", "n|sam|0||"))).toString())
            assertEquals(listOf(endFor(Grant("n", "sam"))), store.read(user, ws).owed.ends)
            file.writeText("{")
            store.pend(user, ws) { FamilyOwed(ends, looks) }
            assertEquals("never written over", "{", file.readText())
        } finally {
            folder.listFiles()?.forEach { it.delete() }
            folder.delete()
        }
    }

    private var storeFolder: java.io.File? = null
    private fun withStore(body: (FamilySharesStore) -> Unit) {
        val folder = java.nio.file.Files.createTempDirectory("family-marks").toFile()
        storeFolder = folder
        try { body(FamilySharesStore(folder)) } finally { folder.listFiles()?.forEach { it.delete() }; folder.delete() }
    }
    private val markUser = "0a0a0a0a-0000-4000-8000-000000000001"
    private val markFolder = "0b0b0b0b-0000-4000-8000-000000000002"
    private fun FamilySharesStore.seen(row: SeenList): List<SeenList> { keepSeen(markUser, markFolder, row); return read(markUser, markFolder).mark!!.seen }
    private fun FamilySharesStore.moved(vararg rows: SeenList): List<SeenList> { keepMark(markUser, markFolder, FamilySharesMark(rows.toList())); return read(markUser, markFolder).mark!!.seen }

    /*
     * A mark only moves forward: a batch's answer arriving after a list edit on the same phone puts nothing older back, row by
     * member list version. Fails if the last write wins: the next batch would then accept the older list, and seal to whoever
     * the edit ended.
     */
    @Test
    fun aLateMarkNeverReplacesANewerOne() = withStore { store ->
        store.seen(SeenList(4uL, 7uL, "d7", listOf("a")))
        val nine = SeenList(5uL, 9uL, "d9", listOf("a"))
        store.seen(nine)
        assertEquals("the edit's version 9 stays; the batch's newer row for another member list is taken",
            listOf(SeenList(4uL, 7uL, "d7", listOf("a")), nine, SeenList(6uL, 10uL, "d10", listOf("a"))),
            store.moved(SeenList(5uL, 8uL, "d8", listOf("a", "ended")), SeenList(6uL, 10uL, "d10", listOf("a", "new"))))
        assertEquals("another list at that version", "d9", store.seen(SeenList(5uL, 9uL, "other", listOf("x")))[1].digest)
    }

    /*
     * An edit, a walk or a roster call moves the mark to the list it read without counting what is new on it as seen: {ana,
     * lee} seen at version 5, then version 7 with {ana, late}, is {ana}, and the same at the next member list. A phone that
     * holds none keeps those of the first list it reads, so what is added later is told from them. Fails if the records of the list just read are kept: what is listed for someone who left,
     * while they are still on the member list, would get the new key.
     */
    @Test
    fun anEditMovesTheVersionAndNeverWhatCountsAsSeen() {
        withStore { store ->
            store.seen(SeenList(3uL, 5uL, "d5", listOf("ana", "lee")))
            assertEquals(listOf(SeenList(3uL, 7uL, "d7", listOf("ana"))), store.moved(SeenList(3uL, 7uL, "d7", listOf("ana", "late"))))
            assertEquals("a walk at the next member list", SeenList(4uL, 8uL, "d8", listOf("ana")),
                store.moved(SeenList(3uL, 7uL, "d7", listOf("ana", "late")), SeenList(4uL, 8uL, "d8", listOf("ana", "late"))).last())
            assertEquals("held at that version already", listOf("ana"), store.moved(SeenList(4uL, 8uL, "d8", listOf("ana", "late"))).last().records)
            assertEquals("no records handed over", listOf("ana"), store.moved(SeenList(5uL, 9uL, "d9", null)).last().records)
        }
        withStore { store ->
            // A row held at that version with its records dropped (for room) is held as it is, never given others again.
            store.seen(SeenList(3uL, 5uL, "d5", listOf("ana")))
            store.seen(SeenList(4uL, 8uL, "d8", null))
            assertEquals(null, store.moved(SeenList(4uL, 8uL, "d8", listOf("ana", "late"))).last().records)
        }
        withStore { store ->
            // The folder's first list, made here: what is listed after it is never counted with it.
            assertEquals("none held", listOf(SeenList(3uL, 1uL, "d1", listOf("mine"))), store.moved(SeenList(3uL, 1uL, "d1", listOf("mine"))))
            assertEquals(listOf(SeenList(3uL, 3uL, "d3", listOf("mine"))), store.moved(SeenList(3uL, 3uL, "d3", listOf("late", "mine"))))
        }
        withStore { store ->
            // Only what was held by then: a later member list's row says nothing of an earlier one.
            store.seen(SeenList(6uL, 9uL, "d9", listOf("ana")))
            assertEquals(listOf("bob"), store.moved(SeenList(4uL, 8uL, "d8", listOf("bob"))).single { it.rosterVersion == 4uL }.records)
        }
    }

    /*
     * A list seen at a version the mark had already moved to holds all of it. Fails if the row already there wins the tie: what
     * someone shared before they leave would never count as seen, and end with them.
     */
    @Test
    fun aListSeenAtAVersionAlreadyMovedToCountsWhole() = withStore { store ->
        store.seen(SeenList(3uL, 5uL, "d5", listOf("ana")))
        store.moved(SeenList(3uL, 7uL, "d7", listOf("ana", "bob")))
        assertEquals(listOf(SeenList(3uL, 7uL, "d7", listOf("ana", "bob"))), store.seen(SeenList(3uL, 7uL, "d7", listOf("ana", "bob"))))
        assertEquals("and an edit after it keeps what was seen", listOf("ana", "bob"), store.moved(SeenList(3uL, 8uL, "d8", listOf("ana", "bob", "mine"))).single().records)
    }

    /* A mark past what the core takes keeps the newest 64 rows, and the newest rows' records first. Fails if the core would refuse the mark kept. */
    @Test
    fun aMarkIsKeptWithinWhatTheCoreTakes() {
        fun many(from: Int) = FamilySharesMark((from until from + 35).map { SeenList(it.toULong(), it.toULong(), "d$it", List(1500) { n -> "r$n" }) })
        val merged = mergeMarks(many(10), many(45)).seen
        assertEquals(listOf(64, 79), listOf(merged.size, merged.last().rosterVersion.toInt()))
        assertEquals(listOf(false, true, true), merged.takeLast(3).map { it.records != null })
    }

    /*
     * A store made before a sign-out writes, settles, holds and takes nothing after it, so nothing of that session reaches
     * the same account's next one. Fails if any write or delete of it goes through.
     */
    @Test
    fun aStoreFromBeforeASignOutChangesNothing() {
        val noBackup = java.nio.file.Files.createTempDirectory("family-signout").toFile()
        try {
            val user = "0a0a0a0a-0000-4000-8000-000000000001"
            val ws = "0b0b0b0b-0000-4000-8000-000000000002"
            val call = "0c0c0c0c-0000-4000-8000-000000000003"
            val mark = FamilySharesMark(listOf(SeenList(1uL, 1uL, "d", null)))
            val old = FamilySharesStore.at(noBackup)
            FamilyRecords.deleteAll(noBackup)
            fun everyWrite(store: FamilySharesStore) { store.pend(user, ws) { it.copy(ends = listOf(endFor(Grant("n", "x")))) }; store.started(user, ws, "run"); store.keepMark(user, ws, mark); store.hold(user, call, mapOf(ws to mark)) }
            everyWrite(old)
            assertEquals(0, java.io.File(noBackup, FamilyRecords.FOLDER).listFiles().orEmpty().size)
            val next = FamilySharesStore.at(noBackup)
            everyWrite(next)
            val kept = next.read(user, ws)
            assertEquals(FamilySharesStore.Kept(mark, FamilyOwed(listOf(endFor(Grant("n", "x")))), setOf("run")), kept)
            old.pend(user, ws) { FamilyOwed() }
            old.walked(user, ws, "run")
            assertEquals(emptyMap<String, FamilySharesMark>(), old.take(user, call))
            assertEquals(kept, next.read(user, ws))
            assertEquals(mapOf(ws to mark), next.take(user, call))
            // A vault that closed with no wipe yet (a session lost) writes nothing either.
            var open = true
            val closing = FamilySharesStore.at(noBackup) { open }
            open = false
            closing.pend(user, ws) { it.copy(ends = it.ends + endFor(Grant("n", "late"))) }
            assertEquals(kept.owed, next.read(user, ws).owed)
        } finally {
            noBackup.deleteRecursively()
        }
    }

    /*
     * The walker's report counts a link the core couldn't seal again (its secret no longer opens) as ended, not kept, and
     * counts only the nodes the server applied. Fails if an unsealable link is reported kept, or a refused node's grants
     * are counted (they keep the old key).
     */
    @Test
    fun theReportCountsUnsealableLinksEndedAndOnlyAppliedNodes() {
        val rotated = com.hushos.core.RotatedNode("n", ByteArray(0), false, null, emptyList(), emptyList(), emptyList(), listOf("l1"))
        val node = com.hushos.core.CarriedNode(rotated, listOf("s1", "l1"), listOf(com.hushos.core.EndedShare("s2", com.hushos.core.CarryReason.NOT_LISTED)), 0u)
        assertEquals(CarryTally(carried = 1, ended = 2), CarryTally.of(node))
        val tallies = mapOf("a" to CarryTally(carried = 1), "b" to CarryTally(carried = 2, ended = 1))
        assertEquals(CarryTally(carried = 1), CarryTally.applied(tallies, setOf("a")))
    }

    /* The walker's report: the warning about removed people's shares is said only when there are any, and ended ones only when any ended. */
    @Test
    fun theWalkersReportNamesRemovedPeoplesSharesOnlyWhenThereAreAny() {
        assertEquals(listOf("3 shares kept."), CarryTally(carried = 3).lines())
        assertEquals(listOf("1 share kept.", "1 was made by someone no longer in the family. Check it in Shared outside the family.", "2 shares ended."),
            CarryTally(carried = 1, ended = 2, fromRemoved = 1).lines())
        assertEquals("2 were made by people no longer in the family. Check them in Shared outside the family.", CarryTally(carried = 2, fromRemoved = 2).lines()[1])
    }

    /*
     * A list someone wrote out of turn is written again by a manager's device, then read again and the change made over it.
     * Only that: an older copy is never repaired, a device that can't repair it goes no further, and repairs stop at three.
     * Fails if a repairable refusal is thrown without a repair, an older one is repaired, or a device repairs for ever.
     */
    @Test
    fun aListWrittenOutOfTurnIsRepairedBeforeTheChange() {
        val unlinked = REPAIRABLE_LISTS.first()
        val repaired = Folder(1, listOf("a"))
        repaired.refusals.addAll(REPAIRABLE_LISTS)
        repaired.repairAnswers.addAll(listOf(true, true))
        update(repaired, add = "b")
        assertEquals(2, repaired.repairsAsked)
        assertEquals(setOf("a", "b"), repaired.digests.toSet())

        val member = Folder(1, listOf("a"))
        member.refusals.add(unlinked)
        assertThrows(com.hushos.core.CoreException::class.java) { update(member, add = "b") }
        assertTrue(member.writes.isEmpty())

        val replayed = Folder(1, listOf("a"))
        replayed.refusals.add(OLDER_LIST)
        replayed.repairAnswers.add(true)
        assertThrows(com.hushos.core.CoreException::class.java) { update(replayed, add = "b") }
        assertEquals(0, replayed.repairsAsked)

        val losing = Folder(1, listOf("a"))
        repeat(5) { losing.refusals.add(unlinked); losing.repairAnswers.add(true) }
        assertThrows(com.hushos.core.CoreException::class.java) { update(losing, add = "b") }
        assertEquals(LIST_REPAIRS, losing.repairsAsked)
    }

    /*
     * The mark's document number is kept in a file of its own: a build from before it reads the folder's file and writes it back
     * with what it knows, and the number still stands, only ever raised. Held marks of a roster call keep theirs too. Fails if the
     * number is kept where such a build drops it (this phone could no longer tell a list written out of turn from an older copy),
     * or a lower one replaces it.
     */
    @Test
    fun theNumberOutlivesAnOlderBuildRewritingTheMarks() = withStore { store ->
        store.keepMark(markUser, markFolder, FamilySharesMark(listOf(SeenList(3uL, 4uL, "four", listOf("r"))), 9uL))
        // The folder's file as 1.15.1 writes it back: `seen`, `pending` and `runs`, and nothing else.
        val file = java.io.File(storeFolder!!, "${markUser}_$markFolder.shares")
        val old = JSONObject(file.readText())
        old.getJSONArray("seen").put(JSONArray().put(4).put(5).put("five"))
        file.writeText(JSONObject().put("seen", old.getJSONArray("seen")).put("pending", JSONArray()).put("runs", JSONArray()).toString())
        val read = store.read(markUser, markFolder).mark!!
        assertEquals(9uL, read.documentVersion)
        assertEquals(listOf("four", "five"), read.seen.map { it.digest })
        store.keepMark(markUser, markFolder, FamilySharesMark(listOf(SeenList(4uL, 6uL, "six")), 4uL))
        assertEquals(9uL, store.read(markUser, markFolder).mark!!.documentVersion)
        store.keepSeen(markUser, markFolder, SeenList(4uL, 7uL, "seven"), 12uL)
        assertEquals(12uL, store.read(markUser, markFolder).mark!!.documentVersion)
        // Not even where the rows are gone (a file that didn't survive): the number outlives them.
        file.delete()
        store.keepMark(markUser, markFolder, FamilySharesMark(listOf(SeenList(4uL, 8uL, "eight")), 3uL))
        assertEquals(12uL, store.read(markUser, markFolder).mark!!.documentVersion)
        store.hold(markUser, "0c0c0c0c-0000-4000-8000-000000000003", mapOf(markFolder to FamilySharesMark(listOf(SeenList(5uL, 8uL, "eight")), 14uL)))
        assertEquals(14uL, store.take(markUser, "0c0c0c0c-0000-4000-8000-000000000003").getValue(markFolder).documentVersion)
    }

    /*
     * A row no list could have (more than 2^32 versions above the document number it is measured from: its own mark's, or the
     * merged one for a mark kept without) goes when marks merge, as the web's mergeMarks drops it. Fails if it stays: it would
     * be the newest for good, and every list after it refused.
     */
    @Test
    fun aRowNoListCouldHaveGoesWhenMarksMerge() {
        val numbered = mergeMarks(FamilySharesMark(listOf(SeenList(3uL, 5uL + LIST_VERSIONS_AHEAD + 1uL, "planted"), SeenList(4uL, 5uL + LIST_VERSIONS_AHEAD, "edge")), 5uL),
            FamilySharesMark(emptyList()))
        assertEquals(listOf("edge"), numbered.seen.map { it.digest })
        assertEquals(5uL, numbered.documentVersion)
        // A mark kept without the number is measured from the other's.
        val unnumbered = mergeMarks(FamilySharesMark(listOf(SeenList(3uL, 7uL + LIST_VERSIONS_AHEAD + 1uL, "planted"))), FamilySharesMark(listOf(SeenList(4uL, 6uL, "six")), 7uL))
        assertEquals(listOf("six"), unnumbered.seen.map { it.digest })
        // With no number on either, nothing is out of reach, as before.
        assertEquals(listOf("far"), mergeMarks(FamilySharesMark(listOf(SeenList(3uL, LIST_VERSIONS_AHEAD * 4uL, "far"))), FamilySharesMark(emptyList())).seen.map { it.digest })
    }

    /* What a manager is told of shares a repair left off (the web's endingWords). Fails on any word that differs. */
    @Test
    fun theEndingWordsNameTheItemsOrSaySome() {
        val again = "If someone loses access, share with them again."
        assertEquals(null, endingWords("Family", emptyList()))
        assertEquals("Some shares of “Beach” in “Family” will end. $again", endingWords("Family", listOf("Beach")))
        assertEquals("Some shares of “Beach” and “Tax” in “Family” will end. $again", endingWords("Family", listOf("Beach", "Tax", "Beach")))
        assertEquals("Some shares of “A”, “B” and “C” will end. $again", endingWords(null, listOf("A", "B", "C")))
        assertEquals("Some shares in “Family” will end. $again", endingWords("Family", listOf("A", "B", "C", "D")))
        assertEquals("Some shares in “Family” will end. $again", endingWords("Family", listOf("Beach", null)))
        assertEquals("Some shares will end. $again", endingWords(null, listOf(null)))
        assertEquals("A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here.", WalkWaits(false).message)
        assertEquals("HushOS tries again by itself.", WalkWaits(true).message)
    }
}
