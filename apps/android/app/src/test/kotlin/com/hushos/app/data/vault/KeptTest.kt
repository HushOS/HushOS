package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.Wrapped
import com.hushos.app.data.addedBy
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.sync
import com.hushos.app.data.freshMirror
import com.hushos.app.data.inVersionTwo
import com.hushos.app.data.keptInFront
import com.hushos.app.data.linkUnder
import com.hushos.app.data.movedBy
import com.hushos.app.data.rekeyedBy
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.renamedBy
import com.hushos.app.data.trust.metadataVerdict
import com.hushos.app.data.worded
import com.hushos.core.Integrity
import com.hushos.core.KeptAnswer
import com.hushos.core.KeptWorkspaceKey
import com.hushos.core.LinkContext
import com.hushos.core.MetadataContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.judgeKept
import com.hushos.core.linkSecretOpen
import com.hushos.core.metadataWordsOpen
import com.hushos.core.randomBytes
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
import java.util.concurrent.atomic.AtomicInteger

/*
 * What the owner's phone does with the keys and names the server kept when someone else's move or rename replaced them
 * (Kept.kt), with the real core, Vault and DriveApi against a fake server that keeps and numbers as the real one does
 * (KeptShelf). The iPhone's twin is KeptTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class KeptTest {
    private val carol = "c1c26e88-6ce1-4df7-8255-6541e9bc5bdc"
    private val dave = "db3965a1-151b-4107-8d6e-69e93070d0a9"
    private val server = FakeDrive()
    private val a = server.folder(server.root, "A")
    private val b = server.folder(server.root, "B")
    private val f = server.file(a, "f.txt", ByteArray(40))
    private val g = server.file(b, "g.txt", ByteArray(40))
    private val shelf = KeptShelf().also { server.shelf = it }
    private lateinit var vault: Vault
    /* Each write as it was sent. */
    private val sent = java.util.Collections.synchronizedList(ArrayList<Pair<List<String>, JSONObject>>())
    private val context: Context get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("kept-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
        listening { _, _, _ -> null }
        vault = phone()
    }

    @After
    fun close() = server.close()

    /* What the passes take the time from. */
    private var clock = 1_800_000_000_000L
    private fun phone() = Vault(context, DriveApi(Shared.session(context)!!)).apply { keptNow = { clock } }

    /* Every write noted, and `answer` asked first. */
    private fun listening(answer: (method: String, path: List<String>, query: Map<String, String>) -> Pair<Int, JSONObject>?) {
        server.extraRoutes = { method, path, query, body ->
            if (method != "GET") sent.add(path to body)
            answer(method, path, query)
        }
    }

    private fun bodies(last: String) = sent.filter { it.first.last() == last }.map { it.second }

    /* One look after a sync that said what the server's feed says now, a minute after the last one unless it says otherwise. */
    private fun look(vault: Vault = this.vault, after: Long = 60_000L): List<RestoredItem> {
        clock += after
        vault.heardKept(server.workspace, !shelf.isEmpty, server.head)
        return pass(vault)
    }

    private fun pass(vault: Vault = this.vault): List<RestoredItem> = ArrayList<RestoredItem>().also { restored ->
        for (ws in vault.keptToCheck()) vault.checkKept(ws, restored::add)
    }

    private fun names(vararg ids: String) = ids.map { server.record(it).name }

    // Nothing to repair.

    /* An honest move is confirmed at the number it was checked at, and nothing else is sent or said. */
    @Test
    fun anHonestMoveIsConfirmedAndNothingIsSaid() {
        server.movedBy(carol, f, b)
        val seq = server.node(f).changeSeq
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(listOf(listOf(f to seq)), shelf.confirmed)
        assertEquals(listOf("confirm"), sent.map { it.first.last() })
        assertTrue(shelf.isEmpty)
    }

    /* The app may name a drive in capitals; the server's ids reach the core as they came, or it would refuse every page. */
    @Test
    fun aDriveNamedInCapitalsIsStillLookedThrough() {
        server.movedBy(carol, f, b)
        vault.heardKept(server.workspace.uppercase(), true, server.head)
        vault.checkKept(server.workspace.uppercase()) {}
        assertTrue(shelf.isEmpty)
    }

    /*
     * An answer of the real server's (packages/drive's server.kept-reply.test.ts holds the fixture to it), as this app's client
     * reads it and hands it on. Fails if anything on the way changes an id, a number or an envelope: the core would refuse the
     * page, or open nothing.
     */
    @Test
    fun aRealServersAnswerIsJudgedAsItCame() {
        val real = JSONObject(File("../../../crates/hushos-core/fixtures/kept-reply.json").readText())
        val ids = real.getJSONObject("items")
        val ws = real.getString("workspaceId")
        server.extraRoutes = { _, path, _, _ -> if (path.last() == "kept") 200 to JSONObject(real.getString("reply")) else null }
        val body = vault.api.kept(ws)
        judgeKept(ws, listOf(KeptWorkspaceKey(1uL, base64urlDecode(real.getString("workspaceKey")))), body, null).use { judged ->
            val answers = judged.verdicts().associate { it.id to it.answer }
            assertEquals(KeptAnswer.Confirm, answers[ids.getString("honest")])
            val lost = answers[ids.getString("lost")] as KeptAnswer.Repair
            assertEquals(listOf(ids.getString("from")), lost.key!!.from)
            assertEquals(ids.getString("by"), lost.`by`)
            assertEquals("renamed.txt", judged.nameOf(ids.getString("renamed"))!!.name)
            // A name nothing opens is taken along by a key change, and once one has done that, marked, there is no more to do.
            assertEquals(KeptAnswer.Repair(null, null, newKeys = true, `by` = null), (answers[ids.getString("unnamed")] as KeptAnswer.Repair).copy(`by` = null))
            assertEquals(KeptAnswer.Confirm, answers[ids.getString("marked")])
            KeptPage(body, JSONObject(body), judged).let { page -> assertEquals(listOf("frozen"), ids.keys().asSequence().filter { page.isFrozen(ids.getString(it)) }.toList()) }
        }
    }

    /* Two thousand honest moves, as a folder emptied by someone: all confirmed in one pass, a page at a time. */
    @Test
    fun twoThousandHonestMovesAreConfirmedInOnePass() {
        val key = server.keyOf(a)
        repeat(2000) { server.movedBy(carol, server.addedBy(dave, a, key, "$it.txt"), b) }
        val started = System.nanoTime()
        assertEquals(emptyList<RestoredItem>(), look())
        println("2,000 honest moves: ${(System.nanoTime() - started) / 1_000_000} ms")
        assertTrue(shelf.isEmpty)
        assertEquals(10, shelf.asked.size)
        assertEquals(List(10) { 200 }, shelf.confirmed.map { it.size })
    }

    /*
     * The whole way, from the drive's own feed: a sync hears that something is kept, the item is put right, and the next sync
     * hears there is nothing left. Fails if the feed's word isn't taken in, or if the list keeps the row as it was broken.
     */
    @Test
    fun aSyncHearsThatSomethingIsKept() {
        vault.buildCatalogue()
        assertEquals(emptyList<String>(), vault.keptToCheck())
        server.movedBy(carol, a, b, Wrapped.Garbage)
        vault.sync()
        assertEquals(listOf(server.workspace), vault.keptToCheck())
        assertEquals(listOf(a), pass().map { it.nodeId })
        vault.sync()
        assertEquals(emptyList<String>(), vault.keptToCheck())
        assertEquals(listOf("A", "g.txt"), vault.listChildren(b).map { it.name })
        assertEquals(listOf("f.txt"), vault.listChildren(a).map { it.name })
    }

    // Repairs.

    /*
     * A move whose key opens for nobody: the kept one goes back by a move naming the row it was found wrong in and its epoch,
     * never as the same key, and the item gets new ones. Nobody is asked anything, and the app hears whose change it was.
     */
    @Test
    fun aMoveThatOpensForNobodyIsPutRight() {
        val epoch = server.node(f).keyEpoch
        server.movedBy(carol, f, b, Wrapped.Garbage)
        val seq = server.node(f).changeSeq
        assertEquals(listOf(RestoredItem(server.workspace, f, carol)), look())
        val move = bodies("parent").single()
        assertEquals(listOf<Any>(b, epoch, seq), listOf(move.getString("parentId"), move.getLong("keyEpoch"), move.getInt("changeSeq")))
        assertFalse(move.has("sameKey"))
        assertTrue(server.node(f).keyEpoch > epoch)
        assertEquals(listOf("f.txt"), names(f))
        assertTrue(shelf.isEmpty)
    }

    /*
     * A folder's key swapped for another that opens, and a second device that saw the other puts a file in under it, and
     * another was there before. After the repair both open, under the folder's new key. Fails if the key change takes what only
     * the kept key opens for broken.
     */
    @Test
    fun whatASecondDeviceWroteUnderASwappedKeyOpensAfterTheRepair() {
        val other = randomBytes(32u)
        server.movedBy(carol, a, b, Wrapped.Swapped(other))
        val late = server.addedBy(dave, a, other, "late.txt")
        assertEquals(listOf(a), look().map { it.nodeId })
        assertEquals(b, server.node(a).parentId)
        assertEquals(listOf("A", "f.txt", "late.txt"), names(a, f, late))
        assertTrue(shelf.isEmpty)
    }

    /*
     * A key change whose first batch leaves someone out (their account changed), and whose second meets a file only a kept key
     * opens, so the change starts over with what is kept: whom it left out is still said. Fails if the second go forgets them.
     */
    @Test
    fun whomAChangeLeftOutIsSaidAfterItStartsOver() {
        server.pinGrace()
        vault.listChildren(server.root)
        val made = vault.share(vault.item(a)!!, vault.contacts().single(), "viewer")
        server.startOverGrace()
        server.rotationShares[a] = mutableListOf(JSONObject().put("id", made.share.id).put("granteeUserId", server.grace.id).put("grantee", server.grace.served.toJson()))
        server.movedBy(carol, g, a, Wrapped.Garbage)
        server.rotationBatch = 1
        val changed = vault.rotate(vault.item(a)!!)
        assertEquals(listOf(listOf(a)) to setOf(listOf(f), listOf(g)), server.rotationBatches.take(1) to server.rotationBatches.drop(1).toSet())
        assertEquals(1, changed.skipped.size)
        // And what it had applied by then is still counted.
        assertEquals(3, changed.done)
        assertEquals(listOf("A", "f.txt", "g.txt"), names(a, f, g))
    }

    /*
     * A folder nobody can say the right key of: its first name never opened, its key was swapped, renamed under that, then
     * replaced by one that opens for nobody. Nothing is put back or said; the key change opens what is inside with whichever
     * key it had. Fails if a folder whose own row doesn't open can't have its keys changed.
     */
    @Test
    fun aFolderWhoseRightKeyNothingSaysIsReKeyedWithEach() {
        val other = randomBytes(32u)
        server.node(a).metadataEnvelope = base64urlEncode(randomBytes(300u))
        server.movedBy(carol, a, b, Wrapped.Swapped(other))
        val late = server.addedBy(dave, a, other, "late.txt")
        server.renamedBy(carol, a, "Theirs", other)
        server.movedBy(carol, a, server.root, Wrapped.Garbage)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(emptyList<JSONObject>(), bodies("parent"))
        assertEquals(listOf("Theirs", "f.txt", "late.txt"), names(a, f, late))
        assertTrue(shelf.isEmpty)
    }

    /* Only the name is lost: the last one that opens goes back, no keys change, and it is confirmed. The row held is the one written. */
    @Test
    fun aNameThatOpensForNobodyGoesBackWithoutNewKeys() {
        for (folder in listOf(server.root, b)) vault.listChildren(folder)
        val epoch = server.node(g).keyEpoch
        server.renamedBy(carol, g, null)
        val seq = server.node(g).changeSeq
        assertEquals(listOf(carol), look().map { it.by })
        assertEquals(seq, bodies("metadata").single().getInt("changeSeq"))
        assertEquals(listOf("g.txt"), names(g))
        assertEquals(epoch, server.node(g).keyEpoch)
        assertEquals(listOf(g), shelf.confirmed.last().map { it.first })
        assertEquals(server.node(g).changeSeq, vault.item(g)!!.node.changeSeq)
        assertTrue(shelf.isEmpty)
    }

    /* One signed in version 2, whose other half nobody here has, goes back too, re-sealed. Fails if the item waits for it. */
    @Test
    fun aNameInVersionTwoGoesBackReSealed() {
        for (folder in listOf(server.root, b)) vault.listChildren(folder)
        server.inVersionTwo(g)
        server.renamedBy(carol, g, null)
        look()
        assertEquals(listOf("g.txt"), names(g))
        assertEquals(Integrity.RESEALED, metadataVerdict(NodeView.from(server.node(g).json()), vault.trust()))
    }

    /*
     * Moved into a folder whose own key never opened: out, to the top folder. Never back where it came from, which may be shared
     * with other people by now.
     */
    @Test
    fun itComesOutOfAFolderThatNeverOpensToTheTop() {
        server.node(b).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.movedBy(carol, f, b, Wrapped.Garbage)
        look()
        assertEquals(server.root, server.node(f).parentId)
        assertEquals(listOf("f.txt"), names(f))
        assertTrue(shelf.isEmpty)
    }

    // Cut off.

    /*
     * The app ends at each step of a repair, as the server did or didn't hear it. The next opening of the same phone finishes
     * it, and so does another device of the owner's that knows nothing of it but the server's rows.
     */
    private fun cutOff(step: String, landed: Boolean, another: Boolean) {
        val other = randomBytes(32u)
        server.movedBy(carol, a, b, Wrapped.Swapped(other))
        val late = server.addedBy(dave, a, other, "late.txt")
        val state = AtomicInteger() // 0 armed, 1 down, 2 over
        server.beforeAnswer = { method, path ->
            if (state.get() == 1) throw java.io.IOException("Down")
            if (!landed && method == "POST" && path.endsWith(step) && state.compareAndSet(0, 1)) throw java.io.IOException("Down")
        }
        server.dropReply = { method, path -> landed && method == "POST" && path.endsWith(step) && state.compareAndSet(0, 1) }
        look()
        assertEquals("the cut was never reached", 1, state.get())
        assertFalse(shelf.isEmpty)
        state.set(2)
        if (another) for (file in listOf(PendingRotations.FILE, KeptLooks.FILE)) File(context.filesDir, file).delete()
        // As the app opens: the drive, what is owed, then what is kept after each sync.
        val next = phone()
        next.buildCatalogue()
        repeat(3) { next.finishRotations(); look(next); next.sync() }
        assertEquals(listOf("A", "f.txt", "late.txt"), names(a, f, late))
        assertTrue(shelf.isEmpty)
        assertEquals(emptyList<Pair<String, String>>(), PendingRotations.of(context).all())
    }

    @Test fun cutOffBeforeThePutBack() = cutOff("/parent", landed = false, another = false)
    @Test fun cutOffBeforeThePutBackThenAnotherDevice() = cutOff("/parent", landed = false, another = true)
    @Test fun cutOffAfterThePutBack() = cutOff("/parent", landed = true, another = false)
    @Test fun cutOffAfterThePutBackThenAnotherDevice() = cutOff("/parent", landed = true, another = true)
    @Test fun cutOffBeforeTheKeyChange() = cutOff("/rotation", landed = false, another = false)
    @Test fun cutOffAfterTheKeyChangeBegan() = cutOff("/rotation", landed = true, another = false)
    @Test fun cutOffAfterTheKeyChangeBeganThenAnotherDevice() = cutOff("/rotation", landed = true, another = true)
    @Test fun cutOffBeforeABatch() = cutOff("/rotation/nodes", landed = false, another = false)
    @Test fun cutOffAfterABatch() = cutOff("/rotation/nodes", landed = true, another = false)
    @Test fun cutOffAfterABatchThenAnotherDevice() = cutOff("/rotation/nodes", landed = true, another = true)

    // What a key change set aside.

    /*
     * An item in a folder a key change set aside, whose key opens for nobody: left as it is. A key change of it would end at once
     * with nothing done, and the item be taken for put right. Fails if one is begun, anything is sent about the item, or it is
     * told of as restored.
     */
    @Test
    fun anItemInAFolderAKeyChangeSetAsideIsLeftAlone() {
        val epoch = server.node(f).keyEpoch
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.node(b).frozen = true
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(emptyList<List<String>>(), sent.map { it.first })
        assertEquals(emptyList<Pair<String, String>>(), PendingRotations.of(context).all())
        assertEquals(epoch, server.node(f).keyEpoch)
        assertFalse(shelf.isEmpty)
        // Nor asked about at every look: again after some hours, still with nothing sent.
        val asked = shelf.asked.size
        look()
        assertEquals(asked, shelf.asked.size)
        look(after = KeptLooks.SET_ASIDE)
        assertTrue(shelf.asked.size > asked)
        assertEquals(emptyList<List<String>>(), sent.map { it.first })
    }

    /*
     * One set aside itself, a key kept for it opening: it gets that key and then new ones, by a change begun for a set-aside
     * item. Fails if an ordinary one is begun, which ends at once with the item as it was.
     */
    @Test
    fun anItemAKeyChangeSetAsideIsPutRight() {
        val epoch = server.node(f).keyEpoch
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.node(f).frozen = true
        repeat(2) { look() }
        assertEquals(listOf(f to true), server.starts)
        assertFalse(server.node(f).frozen)
        assertTrue(server.node(f).keyEpoch > epoch)
        assertEquals(listOf("f.txt"), names(f))
        assertTrue(shelf.isEmpty)
        assertEquals(emptyList<Pair<String, String>>(), PendingRotations.of(context).all())
    }

    /*
     * The same with its name written over too: the key goes back, and the name with the new keys, in one change. Fails if the name is
     * sent first, which the server refuses while the item is set aside: it would stay as it is for good.
     */
    @Test
    fun anItemSetAsideGetsItsNameBackWithItsNewKeys() {
        val epoch = server.node(f).keyEpoch
        server.renamedBy(carol, f, null)
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.node(f).frozen = true
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() == "metadata" && server.node(f).frozen) 409 to JSONObject().put("code", "frozen").put("message", "This item can’t be changed right now.") else null
        }
        val restored = (0 until 2).flatMap { look() }
        assertFalse(server.node(f).frozen)
        assertTrue(server.node(f).keyEpoch > epoch)
        assertEquals(listOf("f.txt"), names(f))
        assertEquals(listOf(f to carol), restored.map { it.nodeId to it.by })
        assertFalse(server.requests.any { it.endsWith("/metadata") })
        assertTrue(shelf.isEmpty)
    }

    /*
     * The same, but the key is gone again as the change begins, so the change leaves the item as it was: nothing is said to be
     * back. Fails if it is said once the change ended, whatever that came to: its name is still written over.
     */
    @Test
    fun anItemItsChangeSetsAsideAgainIsNotSaidToBeBack() {
        val epoch = server.node(f).keyEpoch
        server.renamedBy(carol, f, null)
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.node(f).frozen = true
        server.extraRoutes = { method, path, _, _ ->
            if (method == "POST" && path.last() == "rotation" && shelf.keys[f] != null) {
                shelf.keys.remove(f)
                shelf.names.remove(f)
                server.node(f).keyEnvelope = base64urlEncode(randomBytes(72u))
                server.touch(f)
            }
            null
        }
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(setOf(f to true), server.starts.toSet())
        assertFalse(server.running(f))
        assertEquals(listOf(listOf(f)), server.freezes)
        assertEquals(epoch, server.node(f).keyEpoch)
    }

    /*
     * An item with a name nothing opens, moved so that its key doesn't either: the key goes back, and its key change takes the
     * name along as it is. Fails if the name holds up the item's change, and with it every other in the drive.
     */
    @Test
    fun anItemWithNoNameThatOpensGetsItsKeyBackAndNewOnes() {
        val epoch = server.node(f).keyEpoch
        val name = base64urlEncode(randomBytes(300u))
        server.node(f).metadataEnvelope = name
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.movedBy(carol, g, a, Wrapped.Garbage)
        repeat(2) { look() }
        for (id in listOf(f, g)) assertTrue(server.node(id).keyEpoch > epoch)
        assertTrue(runCatching { server.keyOf(f) }.isSuccess)
        assertEquals(true to name, server.node(f).metadataUnopened to server.node(f).metadataEnvelope)
        assertEquals(listOf("g.txt"), names(g))
        assertFalse(server.running(f) || server.running(g))
        assertTrue(shelf.isEmpty)
        assertEquals(emptyList<Pair<String, String>>(), PendingRotations.of(context).all())
    }

    /*
     * A folder's key change meets a file whose name, or version, an earlier change took along since nothing opened it. It goes
     * along again, byte for byte, even where this app's key happens to open what is marked: sealed again it would be someone
     * else's, taken for the file's own.
     */
    private fun aKeyChangeTakesAlongWhatIsMarked(mark: (FakeDrive.Node) -> Unit, envelope: (FakeDrive.Node) -> String) {
        mark(server.node(f))
        val before = envelope(server.node(f))
        vault.listChildren(server.root)
        vault.rotate(vault.item(a)!!)
        assertEquals(before, envelope(server.node(f)))
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
        assertFalse(server.running(a))
        assertEquals(emptyList<List<String>>(), server.looks)
    }
    @Test fun aKeyChangeTakesAlongANameThatIsMarked() = aKeyChangeTakesAlongWhatIsMarked({ it.metadataUnopened = true }) { it.metadataEnvelope }
    @Test fun aKeyChangeTakesAlongAVersionThatIsMarked() = aKeyChangeTakesAlongWhatIsMarked({ it.version!!.unopened = true }) { it.version!!.contentKeyEnvelope }

    /* The folder's key swapped for `other` and put back by the same person: both are kept, and what is in it opens under its own. */
    private fun swappedAndBack(id: String, other: ByteArray) {
        val own = server.keyOf(id)
        val folder = server.node(id).parentId!!
        server.movedBy(carol, id, folder, Wrapped.Swapped(other))
        server.movedBy(carol, id, folder, Wrapped.Swapped(own))
    }

    /*
     * A link whose secret only a former key of its file opens, in a folder's key change. The drive's feed last said that nothing
     * is kept, and it is an old answer. The link goes on, under the file's new key. Fails if its end is sent before the file's
     * own page was read: a link ends for good, and nobody is told.
     */
    @Test
    fun aLinkOnlyAKeptKeyOpensStandsAfterAKeyChange() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        vault.createLink(vault.item(f)!!, null, null)
        val link = server.linksMade.single().getString("linkId")
        val other = randomBytes(32u)
        swappedAndBack(f, other)
        server.rotationLinks[f] = mutableListOf(server.linkUnder(other, f, link))
        vault.heardKept(server.workspace, false, server.head)
        vault.rotate(vault.item(a)!!)
        assertEquals(0, bodies("nodes").flatMap { it.getJSONArray("nodes").let { nodes -> (0 until nodes.length()).map(nodes::getJSONObject) } }
            .sumOf { it.getJSONObject("rotated").getJSONArray("unsealableLinks").length() })
        val (secret, epoch) = server.linksNow.getValue(link)
        assertEquals(server.node(f).keyEpoch, epoch)
        linkSecretOpen(LinkContext(server.workspace, f, epoch.toULong(), link), server.keyOf(f), base64urlDecode(secret))
    }

    /*
     * What was kept of a file is read for one link that nothing opens. Before the batch is in, someone swaps the file's key,
     * makes a link under theirs, and the right key comes back: the batch is refused, and the file goes round again. The new link
     * goes on. Fails if what was read of the file before is taken for what is kept of it now: that link ends for good.
     */
    @Test
    fun aLinkMadeSinceItsItemWasReadStandsAfterAKeyChange() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        repeat(2) { vault.createLink(vault.item(f)!!, null, null) }
        val (dead, link) = server.linksMade.map { it.getString("linkId") }
        server.rotationLinks[f] = mutableListOf(server.linkUnder(randomBytes(32u), f, dead))
        val other = randomBytes(32u)
        var swapped = false
        server.beforeRotationSend = { ids ->
            if (!swapped && f in ids) {
                swapped = true
                val theirs = server.linkUnder(other, f, link)
                swappedAndBack(f, other)
                server.rotationLinks.getValue(f).add(theirs)
            }
        }
        vault.rotate(vault.item(a)!!)
        assertTrue(swapped)
        val ended = bodies("nodes").flatMap { it.getJSONArray("nodes").let { nodes -> (0 until nodes.length()).map(nodes::getJSONObject) } }
            .flatMap { it.getJSONObject("rotated").getJSONArray("unsealableLinks").let { ends -> (0 until ends.length()).map(ends::getString) } }
        assertEquals(setOf(dead), ended.toSet())
        assertEquals(server.node(f).keyEpoch, server.linksNow.getValue(link).second)
    }

    /*
     * A file only a former key of its folder opens, that folder some way down the change and past every page of kept items one
     * change reads. Its folder's own page has the key. Fails if what wasn't read is taken for what isn't there: the change would
     * run for good.
     */
    @Test
    fun whatIsKeptPastThePagesReadStillOpens() {
        server.movedBy(carol, a, b)
        val other = randomBytes(32u)
        val right = server.keyOf(a)
        server.movedBy(carol, a, b, Wrapped.Swapped(other))
        val late = server.addedBy(dave, a, other, "late.txt")
        server.movedBy(carol, a, b, Wrapped.Swapped(right))
        server.keptInFront(26, server.root, dave)
        shelf.page = 1
        for (folder in listOf(server.root)) vault.listChildren(folder)
        vault.rotate(vault.item(b)!!)
        assertFalse(server.running(b))
        assertEquals(listOf("B", "A", "f.txt", "late.txt"), names(b, a, f, late))
    }

    /*
     * A file whose right key wasn't on the page of several items, which said it stops short, in its folder's key change; and the
     * server says once that too many questions were asked. The file's own page is read after a rest, and opens it. Fails if a page
     * that stops short counts as all there is, or if the change ends at the refusal.
     */
    @Test
    fun whatThePageOfSeveralHadNoRoomForIsReadByItself() {
        vault.listChildren(server.root)
        server.movedBy(carol, f, a, Wrapped.Garbage)
        server.movedBy(carol, g, b)
        shelf.crowded = true
        vault.keptRest = 1
        var refused = false
        listening { _, path, _ ->
            // A server from before looks: what is kept is all there is to go by.
            if (path.last() == "look") 501 to JSONObject().put("code", "unsupported").put("message", "This server needs an update first.")
            else if (!refused && path.last() == "kept" && shelf.asked.isNotEmpty()) { refused = true; 429 to JSONObject().put("message", "Too many requests") } else null
        }
        vault.rotate(vault.item(a)!!)
        assertTrue(refused)
        assertEquals(listOf("page:", "item:$f"), shelf.asked.filter { it != "item:$a" })
        assertFalse(server.running(a))
        assertEquals(listOf("A", "f.txt"), names(a, f))
    }

    /*
     * A name with a field this app can't show (a later app's, or a careless one's): the judge and the web read it, so a key change
     * goes through it, and it says word for word what it did. Fails if the change stops at a name it can't show, for good, or
     * writes it again in its own words.
     */
    @Test
    fun aKeyChangeTakesANameItCantShowAsItIs() {
        val words = """{"name":"f.txt","mime":5,"later":{"x":[1]}}"""
        server.worded(f, words)
        vault.listChildren(server.root)
        vault.rotate(vault.item(a)!!)
        assertFalse(server.running(a))
        val node = server.node(f)
        assertEquals(server.node(a).keyEpoch, node.keyEpoch)
        val ctx = MetadataContext(server.workspace, f, node.metadataVersion.toULong())
        assertEquals(words, String(metadataWordsOpen(ctx, server.keyOf(f), base64urlDecode(node.metadataEnvelope))))
    }

    /*
     * A file whose key opens for nobody, and with it a version nothing opens any more, or that an earlier change marked as one.
     * Its key goes back and it gets new ones, the version taken along and marked. Fails if the change stops at the version: it would
     * run for good, and keep every other in the drive from beginning.
     */
    private fun aVersionGoesAlong(spoil: (FakeDrive.Version) -> Unit) {
        spoil(server.node(f).version!!)
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.movedBy(carol, g, a, Wrapped.Garbage)
        look()
        assertEquals(listOf("f.txt", "g.txt"), names(f, g))
        assertEquals(listOf(true, false), listOf(f, g).map { server.node(it).version!!.unopened })
        assertFalse(server.running(f))
        assertTrue(listOf(f, g).all { id -> server.rotationBatches.any { id in it } })
    }
    @Test fun aVersionNothingOpensGoesAlongWithItsFilesNewKeys() = aVersionGoesAlong { it.contentKeyEnvelope = base64urlEncode(randomBytes(120u)) }
    @Test fun aVersionTakenAlongOnceGoesAlongAgain() = aVersionGoesAlong { it.unopened = true }

    /* A folder's key change begun, and the folder in the Trash since: walked to its end all the same. Fails if it can't be listed there and the change runs for good. */
    @Test
    fun aKeyChangeOfAFolderInTheTrashIsFinished() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        val held = vault.item(a)!!
        server.trash(a)
        vault.rotate(held)
        assertFalse(server.running(a))
        assertEquals(listOf("A", "f.txt"), names(a, f))
    }

    /*
     * The answer to a name put back comes after someone else renamed the file again and this phone read that: the newer name
     * stays on the screen. Fails if a late answer replaces a row read since.
     */
    @Test
    fun aLateAnswerNeverReplacesANewerRow() {
        for (folder in listOf(server.root, b)) vault.listChildren(folder)
        server.renamedBy(carol, g, null)
        var newer = 0
        server.dropReply = { _, path ->
            if (newer == 0 && path.endsWith("$g/metadata")) {
                server.renamedBy(carol, g, "newer.txt")
                newer = server.node(g).changeSeq
                vault.open(com.hushos.app.data.drive.NodeView.from(server.node(g).json()), replace = true)
            }
            false
        }
        look()
        assertTrue(newer > 0)
        assertEquals("newer.txt" to newer, vault.item(g)!!.let { it.name to it.node.changeSeq })
    }

    /*
     * As many repairs as a pass makes are refused each time for a reason that passes (another key change runs), at the front of what
     * is kept. The one behind them gets its turn at the next pass. Fails if every pass begins with the same ones.
     */
    @Test
    fun repairsRefusedAgainAndAgainDontKeepTheOthersWaiting() {
        val front = server.keptInFront(KEPT_REPAIRS, b, dave, Wrapped.Garbage)
        server.movedBy(carol, f, b, Wrapped.Garbage)
        listening { _, path, _ ->
            if (path.last() == "parent" && path[path.size - 2] in front) 409 to JSONObject().put("code", "rotating").put("message", "Keys are being rotated.") else null
        }
        look()
        look()
        assertEquals(listOf("f.txt"), names(f))
        // And those are tried again once the look is through.
        listening { _, _, _ -> null }
        repeat(2) { look(after = KeptLooks.LONG_REST) }
        assertEquals((1..KEPT_REPAIRS).map { "$it.txt" }, names(*front.toTypedArray()))
    }

    /*
     * A new version saved, and its name sealed again with it: the write names the row it was made from, so the owner's own saving
     * leaves nothing kept. Fails if it doesn't, and every save of a shared file has it looked at again.
     */
    @Test
    fun savingANewVersionLeavesNothingToLookAt() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        val held = vault.item(f)!!
        val file = java.io.File.createTempFile("saved", ".txt").apply { writeBytes(ByteArray(10)); deleteOnExit() }
        vault.upload(file, "f.txt", "text/plain", a, held)
        assertTrue(bodies("metadata").single().has("changeSeq"))
        assertTrue(shelf.isEmpty)
    }

    /*
     * A new version's completion loses its answer, and another device gives the file new keys before it is asked again. The name
     * goes with the new version under the key the file has by then. Fails if it goes under the one the version was begun with: the
     * file would have no name anyone can open.
     */
    @Test
    fun aVersionWhoseAnswerWasLostIsNamedUnderTheKeyTheFileHasNow() = savedAcrossAKeyChange(listOf(f))

    /* The same, the file's folder given new keys with it, as a folder's key change does. */
    @Test
    fun aVersionWhoseAnswerWasLostIsNamedAfterItsFoldersKeyChangeToo() = savedAcrossAKeyChange(listOf(a, f))

    /*
     * The same, renamed by that device as well: the newer name stands, and the version is in. Fails if the name the upload began
     * with is signed over it: with the newer row's number, the server keeps nothing of the one it replaces.
     */
    @Test
    fun aNameGivenBeforeTheLostAnswerWasAskedAgainStands() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        val file = java.io.File.createTempFile("saved", ".txt").apply { writeBytes(ByteArray(10)); deleteOnExit() }
        val before = server.node(f).version?.id
        var lost = false
        server.dropReply = { _, path ->
            (!lost && path.endsWith("/complete")).also { if (it) { lost = true; server.rekeyedBy(carol, f); server.renamedBy(carol, f, "carols.txt") } }
        }
        val saved = vault.upload(file, "f.txt", "text/plain", a, vault.item(f)!!)
        assertTrue(lost)
        assertEquals("carols.txt" to "carols.txt", server.record(f).name to saved.name)
        assertNotEquals(before, server.node(f).version?.id)
    }

    /*
     * A file someone shared on its own, renamed by its owner before the lost answer was asked again: the folder above it isn't
     * this account's to list. Fails if that refusal is given out as the save's: the version is in, and it would be sent again.
     */
    @Test
    fun aSavedFileSharedOnItsOwnIsNoFailureOnceItsOwnerRenamedIt() {
        val t = server.file(server.graceRoot, "t.txt", ByteArray(5))
        server.shareWithMe(t)
        server.pinGrace()
        val held = vault.mountShares().single().root!!
        listening { _, path, _ -> if (path.takeLast(2) == listOf(server.graceRoot, "children")) 404 to JSONObject().put("code", "not-found").put("message", "Not found") else null }
        val file = java.io.File.createTempFile("saved", ".txt").apply { writeBytes(ByteArray(10)); deleteOnExit() }
        var lost = false
        server.dropReply = { _, path -> (!lost && path.endsWith("/complete")).also { if (it) { lost = true; server.renamedBy(carol, t, "theirs.txt") } } }
        val saved = vault.upload(file, "t.txt", "text/plain", server.graceRoot, held)
        assertTrue(lost)
        assertEquals(t, saved.id)
        assertEquals("theirs.txt", server.record(t).name)
        assertNotEquals(held.node.currentVersion?.id, server.node(t).version?.id)
        assertTrue(bodies("metadata").isEmpty())
    }

    private fun savedAcrossAKeyChange(rekeyed: List<String>) {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        val file = java.io.File.createTempFile("saved", ".txt").apply { writeBytes(ByteArray(10)); deleteOnExit() }
        var lost = false
        server.dropReply = { _, path -> (!lost && path.endsWith("/complete")).also { if (it) { lost = true; rekeyed.forEach { id -> server.rekeyedBy(carol, id) } } } }
        vault.upload(file, "f.txt", "text/plain", a, vault.item(f)!!)
        assertTrue(lost)
        assertEquals("f.txt" to 10uL, server.record(f).let { it.name to it.size })
        assertEquals(server.node(f).changeSeq, vault.item(f)!!.node.changeSeq)
    }

    // Asking no more than it has to.

    /* Nothing opens the item: what is kept stays, and it isn't asked about again until something in the drive changes, the app opened again or not. */
    @Test
    fun anItemNothingOpensIsAskedAboutOncePerChange() {
        server.node(f).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.movedBy(carol, f, b, Wrapped.Garbage)
        look()
        assertEquals(1, shelf.asked.size)
        look()
        look(phone())
        assertEquals(1, shelf.asked.size)
        assertFalse(shelf.isEmpty)
        assertEquals(emptyList<JSONObject>(), bodies("parent"))
        // A drive someone is at work in changes all the time: the same item isn't read again for that, until a rest is over.
        server.movedBy(carol, g, a)
        look()
        assertEquals(1, shelf.asked.size)
        look(after = KeptLooks.LONG_REST)
        assertEquals(2, shelf.asked.size)
        assertTrue(shelf.keys[g].orEmpty().isEmpty())
    }

    /*
     * One item's move fails each time, refused by the server or with no answer. The others are put right all the same, by this
     * pass or the next, and that one is tried again later, not at every look. Fails if an error ends the pass at that item.
     */
    private fun anItemThatFailsHoldsUpNoOther(unanswered: Boolean) {
        val (first, second) = listOf(f, g).sorted()
        for (id in listOf(first, second)) server.movedBy(carol, id, server.root, Wrapped.Garbage)
        val tries = AtomicInteger()
        val down = java.util.concurrent.atomic.AtomicBoolean(true)
        server.beforeAnswer = { _, path ->
            if (down.get() && path.endsWith("$first/parent")) { tries.incrementAndGet(); if (unanswered) throw java.io.IOException("Down") }
        }
        listening { _, path, _ -> if (down.get() && path.takeLast(2) == listOf(first, "parent")) 500 to JSONObject().put("message", "Broken") else null }
        look()
        if (!unanswered) assertTrue("not in the same pass", shelf.keys[second].orEmpty().isEmpty())
        look()
        assertEquals(1, tries.get())
        assertTrue(shelf.keys[second].orEmpty().isEmpty())
        assertEquals(1, shelf.keys[first]!!.size)
        down.set(false)
        vault.buildCatalogue()
        repeat(2) { look(after = KeptLooks.LONG_REST); vault.finishRotations() }
        assertEquals(listOf("f.txt", "g.txt"), names(f, g))
        assertTrue(shelf.isEmpty)
    }

    @Test fun anItemTheServerRefusesHoldsUpNoOther() = anItemThatFailsHoldsUpNoOther(unanswered = false)
    @Test fun anItemNoAnswerComesForHoldsUpNoOther() = anItemThatFailsHoldsUpNoOther(unanswered = true)

    /*
     * Refused because a key change was running, which ends with nothing about the item changed: tried again after the rest,
     * though nothing in the drive has moved. Fails if such an item is set aside, or the drive taken for one with nothing to do.
     */
    private fun whatPassesByItselfIsTriedAgain(route: String) {
        // A key that opens for nobody goes back by a move; a name, by a rename.
        val item = if (route == "parent") f else g
        if (route == "parent") server.movedBy(carol, f, b, Wrapped.Garbage) else server.renamedBy(carol, g, null)
        listening { _, path, _ -> if (path.last() == route) 409 to JSONObject().put("code", "rotating").put("message", "Keys are being changed.") else null }
        assertEquals(emptyList<RestoredItem>(), look())
        listening { _, _, _ -> null }
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1, shelf.asked.size)
        assertEquals(listOf(item), look(after = KeptLooks.LONG_REST).map { it.nodeId })
        assertTrue(shelf.isEmpty)
    }

    @Test fun aMoveRefusedAsKeysChangeIsTriedAgain() = whatPassesByItselfIsTriedAgain("parent")
    @Test fun aRenameRefusedAsKeysChangeIsTriedAgain() = whatPassesByItselfIsTriedAgain("metadata")

    /*
     * The confirm gets no answer that says anything (a 500): the pass ends there, and the drive isn't taken for dealt with, so the
     * next look confirms it. Fails if a failed confirm reads as a look that found nothing to do.
     */
    @Test
    fun aConfirmThatFailsIsAskedAgainAtTheNextLook() {
        server.movedBy(carol, f, b)
        listening { _, path, _ -> if (path.last() == "confirm") 500 to JSONObject().put("message", "Broken") else null }
        look()
        assertFalse(shelf.isEmpty)
        listening { _, _, _ -> null }
        look()
        assertTrue(shelf.isEmpty)
    }

    /* The same for an item read by itself. Fails if it counts as tried before its confirm was answered: the next look goes by it. */
    @Test
    fun aConfirmThatFailsForAnItemReadAloneIsAskedAgain() {
        server.movedBy(carol, f, b)
        server.movedBy(carol, g, a)
        shelf.crowded = true
        listening { _, path, _ -> if (path.last() == "confirm") 500 to JSONObject().put("message", "Broken") else null }
        look()
        assertFalse(shelf.isEmpty)
        listening { _, _, _ -> null }
        look()
        assertTrue(shelf.isEmpty)
    }

    /*
     * More items to read by themselves than one pass may (a page too much to judge at once, each item a repair): the pass puts
     * right only so many, and the next goes on. Fails if what is read alone escapes the pass's limit.
     */
    @Test
    fun itemsReadAloneCountToThePassesLimit() {
        val key = server.keyOf(b)
        repeat(KEPT_REPAIRS + 5) { server.renamedBy(carol, server.addedBy(dave, b, key, "$it"), null) }
        shelf.cut = true
        assertEquals(KEPT_REPAIRS, look().size)
        shelf.cut = false
        assertEquals(5, look().size)
        assertTrue(shelf.isEmpty)
    }

    /*
     * Too much on the page to judge, so each item is read by itself, which can be twenty thousand rows; and the server refuses
     * the key change that would settle it. Once, then, and not at every look of a busy drive: again after some hours.
     */
    @Test
    fun anItemThatCantBeSettledIsntReadAtEveryLook() {
        server.movedBy(carol, f, b)
        server.movedBy(carol, g, a)
        shelf.cut = true
        listening { method, path, _ -> if (method == "POST" && path.last() == "rotation") 500 to JSONObject().put("message", "Broken") else null }
        fun alone() = shelf.asked.count { it == "item:$f" }
        look()
        assertEquals(1, alone())
        // A busy drive: something outside f's folders changes (g, in A). f stays as it was, and isn't read again for that.
        val readG = shelf.asked.count { it == "item:$g" }
        server.renamedBy(carol, g, "busy.txt")
        look(after = KeptLooks.LONG_REST)
        assertEquals(1, alone())
        assertTrue(shelf.asked.count { it == "item:$g" } > readG)
        look(after = KeptLooks.SET_ASIDE)
        assertEquals(2, alone())
    }

    /*
     * An item left as it was is free again once a folder above it changes (it may be put right by now), and not for a change to a
     * folder elsewhere on the page. Fails if what is left is known by its own change number alone, or by the whole page's.
     */
    @Test
    fun aChangeToAFolderAboveFreesWhatWasLeft() {
        server.movedBy(carol, f, b)
        server.movedBy(carol, g, a)
        shelf.cut = true
        listening { method, path, _ -> if (method == "POST" && path.last() == "rotation") 500 to JSONObject().put("message", "Broken") else null }
        fun alone() = shelf.asked.count { it == "item:$f" }
        look()
        assertEquals(1, alone())
        // A, where f's kept key is and g is now: on the page, and no longer above f.
        server.write { server.node(a) }
        look(after = KeptLooks.LONG_REST)
        assertEquals(1, alone())
        server.write { server.node(b) }
        look(after = KeptLooks.LONG_REST)
        assertEquals(2, alone())
    }

    /*
     * A folder nothing here can put right, with more items under it than a pass reads by themselves, each waiting on it: they are
     * left for a while once read, so the pass gets past them, and an item on the next page is put right a few looks later. Fails
     * if an item that waits on its folder costs a read at every pass and is never left.
     */
    @Test
    fun itemsWaitingOnAFolderDontHoldUpTheRest() {
        val key = server.keyOf(b)
        repeat(KEPT_ALONE + 1) { server.renamedBy(carol, server.addedBy(dave, b, key, "$it"), null) }
        server.movedBy(carol, b, server.root, Wrapped.Swapped(randomBytes(32u)))
        val last = server.addedBy(dave, a, server.keyOf(a), "last.txt", id = "ffffffff-ffff-4fff-bfff-ffffffffffff")
        server.renamedBy(carol, last, null)
        // B and what waits on it on the first page, the last item alone on the next; and B's repair refused each time.
        shelf.cut = true
        shelf.page = KEPT_ALONE + 2
        listening { method, path, _ -> if (method == "POST" && (b in path || path.last() == "rotation")) 500 to JSONObject().put("message", "Broken") else null }
        repeat(3) { look() }
        assertEquals(listOf("last.txt"), names(last))
    }

    /*
     * More keys and wraps on the page than the judge tries at once, with nothing left out by the server: each item is taken from
     * that page, not asked for by itself, and the file inside is put right once its folder is, not hours later.
     */
    @Test
    fun aPageTooMuchAtOnceIsTakenApartHere() {
        repeat(143) { server.movedBy(carol, f, a, Wrapped.Garbage) }
        repeat(143) { server.movedBy(carol, a, b, Wrapped.Swapped(randomBytes(32u))) }
        // Up to the folder's key change, which reads for itself.
        var asked: List<String>? = null
        listening { _, path, _ -> if (asked == null && path.last() == "rotation") asked = shelf.asked.toList(); null }
        look()
        assertEquals("page:", asked!!.first())
        assertFalse("item:$f" in asked!!)
        assertEquals(listOf("A"), names(a))
        repeat(2) { look() }
        assertEquals(listOf("f.txt"), names(f))
        assertTrue(shelf.isEmpty)
    }

    /* An answer the judge refuses (an item named twice) ends the pass: nothing is confirmed or repaired, and it isn't asked for again until the drive changes. */
    @Test
    fun aPageTheJudgeRefusesEndsThePassAndIsNotAskedForAgain() {
        server.movedBy(carol, f, b, Wrapped.Garbage)
        listening { method, path, query ->
            if (method != "GET" || path.last() != "kept") null else {
                val page = shelf.page(server::node, server::foldersAbove, query["after"], query["item"])
                val item = page.getJSONArray("items").getJSONObject(0)
                200 to page.put("items", JSONArray(listOf(item, item)))
            }
        }
        repeat(3) { assertEquals(emptyList<RestoredItem>(), look()) }
        assertEquals(1, shelf.asked.size)
        assertTrue(sent.isEmpty())
        assertFalse(shelf.isEmpty)
    }

    /* Too many questions: the pass ends there, and the next goes on from the page it was at, not from the first. */
    @Test
    fun aPassToldToWaitGoesOnFromWhereItWas() {
        shelf.page = 1
        server.movedBy(carol, f, b)
        server.movedBy(carol, g, a)
        listening { _, path, _ -> if (path.last() == "kept" && shelf.asked.size == 1) 429 to JSONObject().put("message", "Too many requests") else null }
        look()
        assertEquals(1, shelf.confirmed.size)
        listening { _, _, _ -> null }
        pass()
        assertEquals(listOf("page:", "page:" + listOf(f, g).min()), shelf.asked)
        assertTrue(shelf.isEmpty)
    }

    /* It changes each time it is confirmed (someone saving to it): looked at a few times, then left for the next pass with nothing dropped. */
    @Test
    fun anItemThatGoesOnChangingIsLeftForLater() {
        server.movedBy(carol, f, b)
        listening { _, path, _ -> if (path.last() == "confirm") server.touch(f); null }
        look()
        assertEquals(4, shelf.confirmed.size)
        assertFalse(shelf.isEmpty)
        listening { _, _, _ -> null }
        look()
        assertTrue(shelf.isEmpty)
    }

    /* A pass puts right only so many items; the next finds the rest. */
    @Test
    fun aPassPutsRightOnlySoMany() {
        val key = server.keyOf(b)
        repeat(KEPT_REPAIRS + 3) { server.renamedBy(carol, server.addedBy(dave, b, key, "$it"), null) }
        assertEquals(KEPT_REPAIRS, look().size)
        assertEquals(3, look().size)
        assertTrue(shelf.isEmpty)
    }

    /* Signed out while a page was on its way: nothing of it is opened, and nothing more is sent or written down. */
    @Test
    fun nothingIsSentAfterASignOut() {
        server.movedBy(carol, f, b, Wrapped.Garbage)
        server.movedBy(carol, g, a)
        server.dropReply = { _, path -> if (path.endsWith("/kept")) vault.close(); false }
        assertEquals(emptyList<RestoredItem>(), look())
        assertTrue(sent.isEmpty())
        assertFalse(File(context.filesDir, KeptLooks.FILE).exists())
    }

    // What the owner's own writes say.

    /* A move and a rename name the number of the row whose key was opened, the move as the same key: the server keeps nothing. */
    @Test
    fun theOwnersMoveAndRenameLeaveNothingToLookAt() {
        for (folder in listOf(server.root, a, b)) vault.listChildren(folder)
        val seq = server.node(f).changeSeq
        vault.move(f, b)
        val move = bodies("parent").single()
        assertEquals(seq, move.getInt("changeSeq"))
        assertTrue(move.getBoolean("sameKey"))
        val moved = server.node(f).changeSeq
        vault.rename(f, "renamed.txt")
        assertEquals(moved, bodies("metadata").single().getInt("changeSeq"))
        assertTrue(shelf.isEmpty)
    }

    /*
     * The row came with a swapped key and this phone still has the right one, at the same epoch. The move says neither that it
     * saw that row nor that its key is the same, so what it replaces is kept. Fails if the number of a row read later is sent
     * beside a key opened earlier, which would have the server drop the only copy of one of them.
     */
    @Test
    fun aKeyFromAnEarlierRowIsNeverSaidToBeThisOnes() {
        for (folder in listOf(server.root, a, b)) vault.listChildren(folder)
        val held = vault.item(f)!!
        val key = vault.nodes.key(held)!!
        server.movedBy(carol, f, a, Wrapped.Swapped(randomBytes(32u)))
        val row = held.copy(node = com.hushos.app.data.drive.NodeView.from(server.node(f).json()))
        vault.nodes.put(row, key)
        assertNull(vault.seen(row.node, key))
        vault.move(f, b)
        val move = bodies("parent").single()
        assertFalse(move.has("changeSeq") || move.has("sameKey"))
        assertEquals(2, shelf.keys[f]!!.size)
    }

    /* Someone else moved it since it was listed, its name untouched: the rename is made from it as it is now, not refused. */
    @Test
    fun aRenameOfSomethingMovedMeanwhileGoes() {
        vault.buildCatalogue()
        server.movedBy(carol, f, b)
        assertEquals("mine.txt", vault.rename(f, "mine.txt").name)
        assertEquals(listOf("mine.txt"), names(f))
        look()
        assertTrue(shelf.isEmpty)
    }

    /* Moved elsewhere before this phone read its drive's feed at all, as the Files provider's vault hasn't: the rename and the move still go. */
    @Test
    fun aWriteBeforeTheDriveWasReadStillGoes() {
        for (folder in listOf(server.root, a, b)) vault.listChildren(folder)
        server.movedBy(carol, f, server.root)
        assertEquals("mine.txt", vault.rename(f, "mine.txt").name)
        server.movedBy(carol, g, server.root)
        vault.move(g, a)
        assertEquals(a, server.node(g).parentId)
        look()
        assertEquals(listOf("mine.txt", "g.txt"), names(f, g))
        assertTrue(shelf.isEmpty)
    }

    /* At its limit only the owner may move an item: anyone else is told so in the server's words, whole. */
    @Test
    fun theLimitIsSaidInTheServersWords() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        val words = "This can’t be moved or renamed again until its owner or a family manager opens the latest HushOS."
        listening { _, path, _ -> if (path.last() == "parent") 409 to JSONObject().put("code", "owner-first").put("message", words) else null }
        val refused = assertThrows(ApiError::class.java) { vault.move(f, b) }
        assertEquals(words, Problems.say(refused, "Couldn’t move it."))
    }
}
