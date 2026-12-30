package com.hushos.app.data.vault

import com.hushos.app.data.shownChanges
import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.PastShelf
import com.hushos.app.data.Wrapped
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.freshMirror
import com.hushos.app.data.movedBy
import com.hushos.app.data.transfers.ImageClean
import com.hushos.app.data.trust.Trust
import com.hushos.app.data.trust.TrustState
import com.hushos.app.data.trust.markOf
import com.hushos.core.GroupIntegrity
import com.hushos.core.Integrity
import com.hushos.core.Listed
import com.hushos.core.RecordVerdict
import com.hushos.core.VersionContext
import com.hushos.core.VersionStatement
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.historyKeyId
import com.hushos.core.randomBytes
import com.hushos.core.versionOpen
import com.hushos.core.versionReseal
import com.hushos.core.versionSign
import org.json.JSONObject
import org.junit.After
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.ui.sharing.VersionMark
import com.hushos.app.ui.sharing.VersionMarks
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
import java.util.UUID

/*
 * A file's earlier versions through a key change of this phone's in its own drive, and after it: opened, judged and restored, by a
 * vault that holds none of the keys the change ended. Through the real Vault, DriveApi and core against FakeDrive, which keeps
 * past keys as the server does (PastShelf).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PastKeysTest {
    private val carol = "c1c26e88-6ce1-4df7-8255-6541e9bc5bdc"
    private val server = FakeDrive()
    private val past = PastShelf().also { server.past = it }
    private val plans = server.folder(server.root, "Plans")
    private val first = "first".toByteArray()
    private val second = "second".toByteArray()
    private val f = server.file(plans, "plan.txt", first)
    private lateinit var vault: Vault
    private val context: Context get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("past-keys-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
        vault = phone()
    }

    @After
    fun close() = server.close()

    /* Another phone of this account: it holds no key but those the server's rows open. */
    private fun phone() = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root); it.listChildren(plans) }
    private fun Vault.file() = item(f)!!
    private fun version(at: Int) = server.node(f).versions[at]
    private fun changeKeys() = vault.rotate(vault.item(plans)!!)
    private fun bytes(vault: Vault, id: String): ByteArray {
        val listed = vault.versions(vault.file()).single { it.id == id }
        return File(context.cacheDir, UUID.randomUUID().toString()).also { vault.download(f, it, listed) }.readBytes()
    }

    /*
     * Two key changes with a save between them: every earlier version still opens to its own bytes on a phone that never had the
     * keys that ended, and is as well attested as before. Fails if a change sends no past keys, forgets an older one, or signs no list.
     */
    @Test
    fun earlierVersionsOpenAfterTwoKeyChanges() {
        val old = version(0).id
        server.newVersion(f, second)
        val then = version(0).id
        vault = phone()
        changeKeys()
        server.newVersion(f, "third".toByteArray())
        vault = phone()
        changeKeys()
        val fresh = phone()
        val versions = fresh.versions(fresh.file())
        assertEquals(listOf("third", "second", "first"), versions.map { String(bytes(fresh, it.id)) })
        val read = fresh.read(versions, fresh.file())
        assertEquals(listOf(null, Listed.LISTED, Listed.LISTED), read.map { it.listed })
        assertTrue(read.all { it.confirmed && it.restoreAs == Integrity.VERIFIED })
        assertEquals(2, past.entries.getValue(f).size)
        assertEquals(setOf(old, then), past.names.keys - version(0).id)
    }

    /* A version saved by an app that didn't name its key: the change finds it, names it, and it is on the list. Fails if it is sealed again as the present one, or left out. */
    @Test
    fun aVersionWithoutANameIsFoundAndNamed() {
        val old = version(0).id
        val before = version(0).contentKeyEnvelope
        server.newVersion(f, second)
        val name = past.names.remove(old)!!
        vault = phone()
        changeKeys()
        assertEquals(name, past.names[old])
        assertEquals(before, server.node(f).versions.single { it.id == old }.contentKeyEnvelope)
        val fresh = phone()
        assertArrayEquals(first, bytes(fresh, old))
        assertEquals(Listed.LISTED, fresh.read(fresh.versions(fresh.file()).filter { it.id == old }, fresh.file()).single().listed)
    }

    /*
     * A version under a key the file had before somebody's move gave it another: only what the server kept of that move opens it,
     * and the change goes and gets it. Fails if the ring goes out with a version said to be under no key, which nobody asks about again.
     */
    @Test
    fun aVersionOnlyAKeptKeyOpensIsFoundInWhatWasKept() {
        val old = version(0).id
        val own = server.keyOf(f)
        server.shelf = KeptShelf()
        server.movedBy(carol, f, plans, Wrapped.Swapped(randomBytes(32u)))
        // Saved since, by a phone that has the key of now.
        server.renameAs(f, "plan.txt")
        server.newVersion(f, second)
        past.names.remove(old)
        vault = phone()
        changeKeys()
        assertEquals(base64urlEncode(historyKeyId(own)), past.names[old]?.first)
        val fresh = phone()
        assertArrayEquals(first, bytes(fresh, old))
    }

    /* What was sent of a past nobody can read as one: the file waits, with the key it had. Fails if it is sealed again without its past. */
    @Test
    fun aPastThatCantBeReadKeepsTheFileWaiting() {
        server.newVersion(f, second)
        val had = server.node(f).keyEpoch
        val real = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            val answer = real?.invoke(method, path, query, body)
            if (path.last() == "work") { past.names.replaceAll { id, (name, epoch) -> if (id == version(1).id) "x" to epoch else name to epoch } }
            answer
        }
        vault = phone()
        runCatching { changeKeys() }
        assertEquals(had, server.node(f).keyEpoch)
        assertTrue(server.rotationBatches.isNotEmpty() && server.rotationBatches.none { f in it })
    }

    /* A new version and a copy say which key they are under. Fails if either leaves its name out: the next key change would have to look for it. */
    @Test
    fun whatIsSavedNamesItsKey() {
        fun named(id: String) = past.names[server.node(id).version!!.id] == base64urlEncode(historyKeyId(server.keyOf(id))) to server.node(id).keyEpoch
        val saved = vault.upload(File(context.cacheDir, "new.txt").apply { writeText("new") }, "new.txt", "text/plain", plans, null).id
        assertTrue(named(saved))
        val copied = vault.copy(f, server.root).id
        assertTrue(named(copied))
    }

    // Restoring.

    /*
     * An earlier version made the newest after a key change: a version of its own over the same stored bytes, under the file's key of
     * now, signed as this person's. Fails if the old record is sent as it is, or signed as one nobody vouches for.
     */
    @Test
    fun anEarlierVersionIsRestoredAsANewOne() {
        val old = version(0)
        server.newVersion(f, second)
        vault = phone()
        changeKeys()
        vault = phone()
        vault.restoreVersion(vault.versions(vault.file()).single { it.id == old.id }, f)
        val now = server.node(f).version!!
        assertNotEquals(old.id, now.id)
        assertEquals(old.objectId, now.objectId)
        assertEquals(base64urlEncode(historyKeyId(server.keyOf(f))) to server.node(f).keyEpoch, past.names[now.id])
        versionOpen(VersionContext(server.workspace, f, now.id, now.objectId), now.suite, server.keyOf(f), base64urlDecode(now.contentKeyEnvelope), null)
        val fresh = phone()
        val read = fresh.read(fresh.versions(fresh.file()).take(1), fresh.file()).single()
        assertEquals(RecordVerdict.Signed(GroupIntegrity(com.hushos.core.GroupVerdict.VERIFIED, null)), read.verdict)
        assertArrayEquals(first, bytes(fresh, now.id))
        // The one whose place it took is there to go back to.
        assertArrayEquals(second, bytes(fresh, fresh.versions(fresh.file()).single { !it.current }.id))
    }

    /* A server without past keys puts the version itself in the present one's place, as every release has. Fails if the phone stops at "not supported". */
    @Test
    fun aServerWithoutTheRouteRestoresTheVersionItself() {
        val old = version(0).id
        server.newVersion(f, second)
        server.past = null
        vault = phone()
        vault.restoreVersion(vault.versions(vault.file()).single { it.id == old }, f)
        assertEquals(old, server.node(f).version!!.id)
    }

    /* Refused for a key change that came between: read again and sent once more, by the id it was given first. Any other refusal is said, and nothing is sent again. */
    @Test
    fun aRestoreGoesOnceMoreAfterAKeyChange() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        server.restoreRefusals.add("rotating" to "Keys are being rotated for this folder. Try again in a moment.")
        vault.restoreVersion(from, f)
        assertEquals(1, server.restores.map { it.getString("versionId") }.distinct().size)
        assertEquals(2, server.restores.size)
        // The list as it is now, the restored one on top.
        val again = vault.versions(vault.file()).single { !it.current }
        server.restoreRefusals.add("held" to "A group manager has paused changes to this folder.")
        val refused = assertThrows(ApiError::class.java) { vault.restoreVersion(again, f) }
        assertTrue(refused.held)
        assertEquals(3, server.restores.size)
        server.restoreRefusals.add("trashed" to "This item is in the Trash.")
        assertEquals("trashed", assertThrows(ApiError::class.java) { vault.restoreVersion(again, f) }.code)
        assertEquals(4, server.restores.size)
    }

    /* Somebody saved while the person looked at the list: their version isn't put aside unseen. Fails if the second try takes whatever is current by then. */
    @Test
    fun aRestoreStopsAtAVersionThePersonDidntSee() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        server.newVersion(f, "theirs".toByteArray())
        val theirs = version(0).id
        assertEquals("stale", assertThrows(ApiError::class.java) { vault.restoreVersion(from, f) }.code)
        assertEquals(theirs, server.node(f).version!!.id)
        // Nor by a list read while it was saved, on which no version is the current one.
        val there = server.node(f).version
        server.node(f).version = null
        val torn = vault.versions(vault.file()).single { it.id == old }
        server.node(f).version = there
        vault = phone()
        assertEquals("stale", assertThrows(ApiError::class.java) { vault.restoreVersion(torn, f) }.code)
        assertEquals(theirs, server.node(f).version!!.id)
        // Nor once this phone has heard of it: the list on the screen is still the one from before.
        vault = phone()
        assertEquals("stale", assertThrows(ApiError::class.java) { vault.restoreVersion(from, f) }.code)
        assertEquals(theirs, server.node(f).version!!.id)
    }

    /*
     * Another device changed the file's keys since this phone read it, so what the server serves of the earlier version's key opens
     * under one this phone doesn't have. Fails if the restore is given up for want of who wrote it.
     */
    @Test
    fun aRestoreGoesOnAfterAKeyChangeThisPhoneHasntHeardOf() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        changeKeys()
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        phone().let { it.rotate(it.item(plans)!!) }
        vault.restoreVersion(from, f)
        assertArrayEquals(first, bytes(phone(), server.node(f).version!!.id))
        assertEquals(1, server.restores.size)
    }

    /*
     * A server without past keys restores whatever is current by then, so the phone looks itself. Fails if a save from between the
     * list on screen and the restore is put aside unseen, or if a version sealed again for a key change this phone hasn't heard of
     * isn't restored after another look.
     */
    @Test
    fun aServerWithoutPastKeysIsLookedAtFirst() {
        val old = version(0).id
        server.newVersion(f, second)
        server.past = null
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        server.newVersion(f, "theirs".toByteArray())
        val theirs = version(0).id
        assertEquals("stale", assertThrows(ApiError::class.java) { vault.restoreVersion(from, f) }.code)
        assertEquals(theirs, server.node(f).version!!.id)
        vault = phone()
        val again = vault.versions(vault.file()).single { it.id == old }
        val before = server.keyOf(f)
        phone().let { it.rotate(it.item(plans)!!) }
        // Such a server has every version sealed again with the file, which the test's own leaves out.
        server.node(f).versions.single { it.id == old }.let {
            val at = VersionContext(server.workspace, f, it.id, it.objectId)
            val sealed = versionReseal(at, it.suite, server.keyOf(f), versionOpen(at, it.suite, before, base64urlDecode(it.contentKeyEnvelope), null))
            it.contentKeyEnvelope = base64urlEncode(sealed)
            it.signature = base64urlEncode(versionSign(server.me.keys.signingSeed, VersionStatement(server.workspace, f, it.id, it.objectId, it.suite), sealed))
        }
        vault.restoreVersion(again, f)
        assertEquals(old, server.node(f).version!!.id)
    }

    /*
     * A file somebody shared by itself, saved by them and its key changed since it was opened here: read again from what is shared,
     * for the folder it is in is theirs. Fails if an editor is told that it changed, however often they try.
     */
    @Test
    fun aFileSharedByItselfIsReadAgainFromTheShares() {
        val theirs = server.folder(server.graceRoot, "Trips")
        val menu = server.file(theirs, "Menu.txt", first)
        server.shareWithMe(menu)
        server.pinGrace()
        vault = phone()
        assertNotNull(vault.mountShares().single().root)
        val old = server.node(menu).version!!.id
        server.newVersion(menu, second)
        val seen = server.node(menu).version!!.id
        vault.restoreVersion(vault.versions(vault.item(menu)!!).single { it.id == old }, menu)
        assertEquals(seen, server.restores.single().getString("expectedVersionId"))
    }

    /*
     * The same of a file whose folder was shared as well and no more is, its keys changed with that: the folder's row is still
     * here, and opens nothing now. Fails if the file is read again from that folder, or its key looked for there.
     */
    @Test
    fun aFileStillSharedAfterItsFolderIsRestored() {
        val trips = server.folder(server.graceRoot, "Trips")
        val menu = server.file(trips, "Menu.txt", first)
        server.shareWithMe(trips)
        server.shareWithMe(menu)
        server.pinGrace()
        vault = phone()
        assertTrue(vault.mountShares().all { it.root != null })
        vault.listChildren(trips, server.graceWorkspace)
        val old = server.node(menu).version!!.id
        server.newVersion(menu, second)
        vault.mountShares()
        val from = vault.versions(vault.item(menu)!!).single { it.id == old }
        val before = server.keyOf(menu)
        server.startRun(trips, 900L)
        for (id in listOf(trips, menu)) server.rekeyedElsewhere(trips, id)
        for (id in listOf(trips, menu)) server.node(id).previous = null
        server.shareRekeyed(menu, null)
        server.stopSharingWithMe(trips)
        // The earlier version is sealed again with the file, which the test's server leaves out.
        server.node(menu).versions.single { it.id == old }.let {
            val at = VersionContext(server.graceWorkspace, menu, it.id, it.objectId)
            val sealed = versionReseal(at, it.suite, server.keyOf(menu), versionOpen(at, it.suite, before, base64urlDecode(it.contentKeyEnvelope), null))
            it.contentKeyEnvelope = base64urlEncode(sealed)
            it.signature = base64urlEncode(versionSign(server.grace.keys.signingSeed, VersionStatement(server.graceWorkspace, menu, it.id, it.objectId, it.suite), sealed))
        }
        server.extraRoutes = { _, segments, _, _ -> if (trips in segments) 404 to JSONObject().put("code", "not-found").put("message", "Not found") else null }
        vault.restoreVersion(from, menu)
        assertEquals(old, server.restores.last().getString("fromVersionId"))
        assertNotNull(vault.nodes.row(server.graceWorkspace, trips))
    }

    /*
     * A file in a folder somebody shared, whose keys they changed since: its folder opens again only with the key the shares bring.
     * Fails if the folder is listed alone, and the row read again is the old one under the key that ended.
     */
    @Test
    fun aFileInASharedFolderIsReadAgainUnderItsNewKey() {
        val trips = server.folder(server.graceRoot, "Trips")
        val menu = server.file(trips, "Menu.txt", first)
        server.shareWithMe(trips)
        server.pinGrace()
        vault = phone()
        assertNotNull(vault.mountShares().single().root)
        val held = vault.listChildren(trips, server.graceWorkspace).single()
        server.startRun(trips, 900L)
        for (id in listOf(trips, menu)) server.rekeyedElsewhere(trips, id)
        for (id in listOf(trips, menu)) server.node(id).previous = null
        server.shareRekeyed(trips, null)
        assertEquals(server.node(menu).keyEpoch.toULong(), vault.readAgain(held)!!.node.keyEpoch)
    }

    /* Another device gave the account new signing keys: refused for the signature, the next try reads them. Fails if it signs with the ones from before again. */
    @Test
    fun aRestoreRefusedForItsSignatureReadsTheAccountsKeysAgain() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        fun asked() = server.requests.count { it.startsWith("GET") && it.contains("/auth/identity") && !it.contains("/auth/identity/") }
        server.restoreRefusals.add("bad-signature" to "This wasn’t signed by your keys.")
        assertThrows(ApiError::class.java) { vault.restoreVersion(from, f) }
        val before = asked()
        vault.restoreVersion(from, f)
        assertTrue(asked() > before)
    }

    /* A version that isn't listed: gone where this account is told of every one, and otherwise not this person's to restore. */
    @Test
    fun aVersionThatIsntListedIsGoneOnlyWhereAllAreTold() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        server.node(f).versions.removeAll { it.id == old }
        assertThrows(NotFound::class.java) { vault.restoreVersion(from, f) }
        past.whole = false
        assertEquals("forbidden", assertThrows(ApiError::class.java) { vault.restoreVersion(from, f) }.code)
        assertTrue(server.restores.isEmpty())
    }

    /* The first version's record sealed and signed once more under the ended key, after the list was made: its owner's, and not the one on the list. */
    private fun sealedOnceMore(ended: ByteArray) = version(1).let {
        val at = VersionContext(server.workspace, f, it.id, it.objectId)
        val again = versionReseal(at, it.suite, ended, versionOpen(at, it.suite, ended, base64urlDecode(it.contentKeyEnvelope), null))
        it.contentKeyEnvelope = base64urlEncode(again)
        it.signature = base64urlEncode(versionSign(server.me.keys.signingSeed, VersionStatement(server.workspace, f, it.id, it.objectId, it.suite), again))
    }

    /*
     * What the versions list shows: nothing beside a version on the list of its key, and "Couldn't check" beside one that isn't, while
     * it opens and has its size. Fails if its own signature is taken for enough, or if the current one is marked with it.
     */
    @Test
    fun theVersionsListMarksWhatIsntConfirmed() {
        server.newVersion(f, second)
        val ended = server.keyOf(f)
        vault = phone()
        changeKeys()
        fun marks() = phone().let { fresh ->
            val shown = fresh.shownVersions(fresh.file())
            assertEquals(listOf(second.size.toLong(), first.size.toLong()), shown.versions.map { shown.sizes[it.id] })
            shown.versions.map { version -> markOf(version, shown.item.node, TrustState.Ready(fresh.trust())) { fresh.confirms(version, shown.item, it) }?.integrity }
        }
        assertEquals(listOf(null, null), marks())
        sealedOnceMore(ended)
        assertEquals(listOf(null, Integrity.UNCHECKED), marks())
    }

    /* The server leaves out the key that ended, and with it the list: the version couldn't be checked. Fails if one that nothing opens passes for one under the present key. */
    @Test
    fun aVersionWhoseKeyIsntServedCouldntBeChecked() {
        server.newVersion(f, second)
        vault = phone()
        changeKeys()
        past.entries.clear()
        val fresh = phone()
        val shown = fresh.shownVersions(fresh.file())
        assertEquals(listOf(true, false), shown.versions.map { fresh.confirms(it, shown.item, fresh.trust()) })
    }

    /* This phone changed the keys itself, and let go of the row, while a list was on screen. Fails if the version is tried only as that list had it. */
    @Test
    fun aVersionOpensAfterThisPhonesOwnKeyChange() {
        server.newVersion(f, second)
        vault = phone()
        val held = vault.file()
        val old = vault.versions(held).single { !it.current }
        changeKeys()
        vault.nodes.forgetRows()
        assertTrue(old.id in vault.renewed(held, old)!!.sizes)
    }

    /*
     * What a version on screen may show is said of the row it was read under and of the row this phone has now: once that one has a
     * later key, or is another row in any way (a key with no new epoch, another name), "Checking" while the versions are read again and "Couldn't check" where they can't be, in the list and over the
     * viewer. Fails if a later key is taken no notice of, if an older answer takes a newer one's place, or if another record that
     * goes by its id is taken for the one that is on screen. Also if a row that is let go of is forgotten, or one that lags behind counts.
     */
    @Test
    fun aVersionOnScreenSaysNothingOnceALaterKeyIsKnown() {
        server.newVersion(f, second)
        val ended = server.keyOf(f)
        vault = phone()
        val held = vault.file()
        val before = vault.shownVersions(held)
        val old = before.versions.single { !it.current }
        val read = VersionsOnScreen(server.workspace, f).asked(1).answered(1, before)
        val ready = TrustState.Ready(vault.trust())
        fun VersionsOnScreen.says(live: Opened?): VersionMark? {
            val marks = shown!!.versions.filterNot { vault.confirms(it, shown!!.item, vault.trust()) }.associate { it.id to unchecked }
            return VersionMarks(saw(live), false, ready, 0, VersionMarks.Judged(shown!!, ready, 0, marks)).of(old, first = VersionMark.Checking)
        }
        assertEquals(listOf(null, null), listOf(held, null).map { read.says(it) })
        // Another key under the epoch it had, as a move can give it, and another name record: neither says which row is newer.
        fun row(keyEnvelope: String = held.node.keyEnvelope, metadataEnvelope: String = held.node.metadataEnvelope) = held.copy(node = held.node.run {
            NodeView(id, workspaceId, parentId, kind, keyEpoch, parentKeyEpoch, keyEnvelope, metadataVersion, metadataEnvelope, currentVersion, trashedAt, null, null, changeSeq, "",
                envelopeSuite, metadataSigner, metadataSignature)
        })
        val same = VersionsOnScreen(server.workspace, f).asked(1).answered(1, ShownVersions(row(), before.versions, before.sizes))
        assertEquals(listOf(null, unchecked, unchecked), listOf(row(), row(keyEnvelope = "swapped"), row(metadataEnvelope = "renamed")).map { same.says(it) })
        changeKeys()
        // This one let go of its row with the change.
        vault = phone()
        val live = vault.file()
        assertEquals(listOf(unchecked, VersionMark.Checking, unchecked), listOf(read, read.asked(2), read.asked(2).answered(2, null)).map { it.says(live) })
        // Let go of, as a key change does with rows, it is still known of; one from before says nothing against what was read since.
        assertEquals(unchecked, read.saw(live).says(null))
        val since = read.asked(2).answered(2, vault.shownVersions(live))
        assertEquals(listOf(null, null), listOf(since.says(held), since.saw(held).says(null)))
        // The server's word of any version is enough, though this phone's row hasn't moved yet.
        val told = ShownVersions(held, listOf(old) + vault.versions(live).filter { it.current }, before.sizes)
        assertEquals(VersionsOnScreen.Standing.UNCHECKED, read.asked(2).answered(2, told).saw(held).standing(old))
        val again = read.asked(2).asked(3).answered(3, vault.shownVersions(live))
        assertEquals(listOf(null, null), listOf(again, again.answered(2, before)).map { it.says(live) })
        sealedOnceMore(ended)
        assertEquals(unchecked, again.answered(2, null).asked(4).answered(4, vault.shownVersions(live)).says(live))
    }

    /*
     * What was found of a version was found by whom was trusted then. Fails if it is shown while it is judged again for somebody who
     * isn't trusted any more or a family's member list that moved, or if it is judged again for a load that found the same people.
     */
    @Test
    fun whatAVersionCarriesEndsWithWhomItWasJudgedBy() {
        server.newVersion(f, second)
        vault = phone()
        val shown = vault.shownVersions(vault.file())
        val place = VersionsOnScreen(server.workspace, f).asked(1).answered(1, shown)
        val ready = TrustState.Ready(vault.trust())
        fun says(family: Boolean, trust: TrustState, moves: Long) = VersionMarks(place, family, trust, moves, VersionMarks.Judged(shown, ready, 1, emptyMap())).of(shown.versions[1])
        val other = TrustState.Ready(com.hushos.app.data.trust.Trust.of(server.me.id, ByteArray(32) { 1 }, emptyList(), emptyList()))
        assertEquals(listOf(null, VersionMark.Checking, unchecked), listOf(TrustState.Ready(vault.trust()), other, TrustState.Failed).map { says(false, it, 2) })
        assertEquals(listOf(null, VersionMark.Checking), listOf(1L, 2L).map { says(true, other, it) })
    }

    private val unchecked = VersionMark.Own(com.hushos.app.data.trust.Unverified.unchecked(server.me.id))

    /*
     * Who ends the keys of a file's drive isn't known: a version under a key that ended couldn't be checked, and the current one is as
     * ever. So too where it is somebody this person no longer trusts, by the same list. Fails if one that once counted always does.
     */
    @Test
    fun aVersionCountsByWhomThisPersonTrustsNow() {
        server.newVersion(f, second)
        vault = phone()
        changeKeys()
        val fresh = phone()
        val shown = fresh.shownVersions(fresh.file())
        fun count(closer: String?, trust: Trust = fresh.trust()) = shown.versions.map { fresh.confirms(it.copy(closer = closer), shown.item, trust) }
        assertEquals(listOf(true, true), count(shown.versions[1].closer))
        assertEquals(listOf(true, false), count(null))
        val others = Trust.of(server.grace.id, base64urlDecode(server.grace.keys.signingPublicKey), emptyList(), emptyList())
        assertEquals(listOf(true, false), count(shown.versions[1].closer, others))
    }

    /* Signed out between the list and the second look: said. Fails if it passes for a file that can't be had. */
    @Test
    fun theEndOfTheSessionIsSaid() {
        server.newVersion(f, second)
        vault = phone()
        val late = phone()
        changeKeys()
        var asked = 0
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "history" && ++asked == 2) 401 to JSONObject().put("message", "Sign in.") else null }
        assertThrows(NotAuthenticated::class.java) { late.shownVersions(late.file()) }
    }

    /*
     * The keys were changed since this phone read the file, a version was sealed again after that, and the second look gets no answer:
     * it opens with the key held here, and no version counts. Fails if that key passes for the present one. With an answer it isn't on
     * its list, and the others count.
     */
    @Test
    fun withoutAnAnswerNoVersionCounts() {
        server.newVersion(f, second)
        val ended = server.keyOf(f)
        vault = phone()
        val late = phone()
        changeKeys()
        sealedOnceMore(ended)
        var asked = 0
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "history" && ++asked == 2) 503 to JSONObject().put("message", "Busy.") else null }
        fun counts() = late.shownVersions(late.file()).let { shown -> (version(1).id in shown.sizes) to shown.versions.map { late.confirms(it, shown.item, late.trust()) } }
        assertEquals(true to listOf(false, false), counts())
        assertEquals(true to listOf(true, false), counts())
    }

    /* A version under a key that a phone which read the file before the last change never had, with another key change and a save after it. */
    private fun savedBetweenTwoChanges(content: ByteArray) {
        server.newVersion(f, content)
        server.newVersion(f, "now".toByteArray())
        vault = phone()
        changeKeys()
    }

    /*
     * The keys were changed since this phone read the file: the list and a version asked for by it are opened after another look at both.
     * Fails if the key held then is the only one tried. One that doesn't open under any key is looked at again once, and stands without a size.
     */
    @Test
    fun aVersionOpensAfterAKeyChangeThisPhoneHasntHeardOf() {
        server.newVersion(f, second)
        vault = phone()
        val behind = listOf(phone(), phone(), phone())
        changeKeys()
        savedBetweenTwoChanges(second)
        assertEquals(listOf(3L, second.size.toLong(), second.size.toLong(), first.size.toLong()), behind[0].let { it.shownVersions(it.file()) }.let { shown -> shown.versions.map { shown.sizes[it.id] } })
        val (late, held) = behind[1] to behind[1].file()
        val from = late.versions(held).single { it.id == version(1).id }
        // That nothing opened it was so when the list was read.
        val now = late.renewed(held, from.copy(unopened = true))!!
        assertTrue(from.id in now.sizes && late.confirms(now.versions.single { it.id == from.id }, now.item, late.trust()))
        assertNull(late.renewed(now.item, now.versions.single { it.id == from.id }))
        // Not to be had just now: that is what is said, not that it doesn't open.
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "history") 503 to JSONObject().put("message", "Busy.") else null }
        assertEquals(503, assertThrows(ApiError::class.java) { behind[2].let { it.renewed(it.file(), from) } }.status)
        server.extraRoutes = null
        assertArrayEquals(second, bytes(late, from.id))
        version(1).contentKeyEnvelope = base64urlEncode(ByteArray(80) { 7 })
        val fresh = phone()
        past.pages = 0
        val shown = fresh.shownVersions(fresh.file())
        assertEquals(listOf(true, false, true, true) to 2, shown.versions.map { it.id in shown.sizes } to past.pages)
    }

    /*
     * The key changed, and by now this account may only read: the version isn't listed, which doesn't make it gone. Fails if it is said
     * to be. Deleted, it is.
     */
    @Test
    fun aVersionNotToldOfIsntSaidToBeGone() {
        server.newVersion(f, second)
        vault = phone()
        val late = listOf(phone(), phone())
        changeKeys()
        savedBetweenTwoChanges(second)
        val from = late[0].versions(late[0].file()).single { it.id == version(1).id }
        server.node(f).versions.removeAt(1)
        past.whole = false
        assertEquals("forbidden", assertThrows(ApiError::class.java) { late[0].renewed(late[0].file(), from) }.code)
        past.whole = true
        assertThrows(NotFound::class.java) { late[1].renewed(late[1].file(), from) }
    }

    /*
     * A version that isn't on the list of its key opens, "couldn't be checked", and one made of it doesn't pass for its writer's.
     * Fails if the version's own signature alone is asked.
     */
    @Test
    fun aVersionThatIsntOnItsListCouldntBeChecked() {
        val old = version(0).id
        server.newVersion(f, second)
        val ended = server.keyOf(f)
        vault = phone()
        changeKeys()
        sealedOnceMore(ended)
        val fresh = phone()
        val listed = fresh.versions(fresh.file()).single { it.id == old }
        val read = fresh.read(listOf(listed), fresh.file()).single()
        assertEquals(Listed.UNLISTED to false, read.listed to read.confirmed)
        assertArrayEquals(first, bytes(fresh, old))
        assertEquals(Integrity.RESEALED, read.restoreAs)
    }

    /*
     * The list that closed the key isn't signed by this account, in its own drive, where every key it ever had is known here: the
     * version is on no list. Fails if it is read as one that may turn out signed yet, and can't be restored at all.
     */
    @Test
    fun aListThisAccountDidntSignIsNone() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        changeKeys()
        past.entries.getValue(f).values.single().signature = base64urlEncode(ByteArray(64) { 7 })
        val fresh = phone()
        val read = fresh.read(fresh.versions(fresh.file()).filter { it.id == old }, fresh.file()).single()
        assertEquals(Listed.UNLISTED to Integrity.RESEALED, read.listed to read.restoreAs)
    }

    /*
     * Somebody's move gave the file another key at the same epoch: this phone, which holds the one from before, makes nothing under
     * that. Fails if the key held is taken for the row's: nobody could open the version.
     */
    @Test
    fun aRestoreGoesUnderTheKeyOfTheRowItNames() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        server.shelf = KeptShelf()
        server.movedBy(carol, f, plans, Wrapped.Swapped(randomBytes(32u)))
        val present = server.node(f).version!!.id
        repeat(2) { assertThrows(Exception::class.java) { vault.restoreVersion(from, f) } }
        assertEquals(present, server.node(f).version!!.id)
        // Told of the row it had, the server takes nothing: that it was sent at all is fine.
        assertTrue(server.restores.none { it.getString("keyEnvelope") == server.node(f).keyEnvelope })
    }

    /* The row here has a key envelope that its folder's key doesn't open, only its name does. Fails if a version is made under a key nobody else gets from it. */
    @Test
    fun aRowWhoseKeyItsFolderDoesntOpenIsntRestored() {
        val old = version(0).id
        server.newVersion(f, second)
        vault = phone()
        val from = vault.versions(vault.file()).single { it.id == old }
        val row = vault.file()
        server.node(f).keyEnvelope = base64urlEncode(randomBytes(72u))
        vault.adoptWritten(NodeView.from(server.node(f).json()), vault.nodes.key(row)!!, row.metadata, row.node.workspaceId, f)
        assertEquals(server.node(f).keyEnvelope, vault.file().node.keyEnvelope)
        assertThrows(Exception::class.java) { vault.restoreVersion(from, f) }
        assertTrue(server.restores.isEmpty())
    }

    // The list.

    /* A history of several pages, each version with the past key it is under. Fails if the first page passes for all of it, or a page's keys are dropped. */
    @Test
    fun aLongHistoryIsReadToItsEnd() {
        repeat(4) { server.newVersion(f, "v$it".toByteArray()) }
        vault = phone()
        changeKeys()
        past.page = 2
        val fresh = phone()
        assertEquals(listOf("v3", "v2", "v1", "v0", "first"), fresh.versions(fresh.file()).map { String(bytes(fresh, it.id)) })
        assertEquals(5, fresh.versionsNow(fresh.file())!!.versions.size)
        // Said on any page that this account isn't told of every version: no list to decide by.
        past.whole = false
        assertNull(fresh.versionsNow(fresh.file()))
    }

    /*
     * A past key's list, 32 bytes for each version there was, comes once and serves every page. Fails if each page brings it again, or
     * the later pages' versions are left without it.
     */
    @Test
    fun aListIsServedOnceAndCountsOnEveryPage() {
        repeat(5) { server.newVersion(f, "v$it".toByteArray()) }
        vault = phone()
        changeKeys()
        past.page = 2
        val fresh = phone()
        val lists = fresh.versions(fresh.file()).mapNotNull { it.pastKey }.map { JSONObject(it).getString("listed") }
        assertEquals(List(5) { base64urlEncode(past.entries[f]!!.values.single().listed) }, lists)
        assertEquals(1, past.lists)
    }

    /* A list signed again after the page that had it: the next page is read whole. Fails if the one from before is taken for it, or none is. */
    @Test
    fun aListSignedAgainBetweenPagesIsReadAgain() {
        repeat(5) { server.newVersion(f, "v$it".toByteArray()) }
        vault = phone()
        changeKeys()
        past.page = 2
        val fresh = phone()
        val again = base64urlEncode(ByteArray(64) { 9 })
        past.afterPage = { if (it == 1) past.entries[f]!!.values.single().run { signature = again; listed = ByteArray(32) { 8 } } }
        val keys = fresh.versions(fresh.file()).mapNotNull { it.pastKey }.map(::JSONObject)
        assertTrue(keys.first().getString("signature") != again)
        assertEquals(listOf(again, base64urlEncode(ByteArray(32) { 8 })), keys.last().run { listOf(getString("signature"), getString("listed")) })
        assertEquals(2, past.lists)
    }

    /*
     * The first page is read again for a list, and somebody's version comes in between: the changes stay those of the first answer, so
     * nothing said yes to by them deletes it. Fails if the later number takes their place.
     */
    @Test
    fun theChangesAreThoseOfTheFirstAnswer() {
        repeat(2) { server.newVersion(f, "v$it".toByteArray()) }
        vault = phone()
        changeKeys()
        val fresh = phone()
        val counted = server.node(f).versionChanges
        past.withheld = true
        val before = past.pages
        past.afterPage = { if (it == before + 1) server.newVersion(f, second) }
        assertEquals(counted, fresh.versionsNow(fresh.file())!!.changes)
        assertEquals(before + 2, past.pages)
        assertEquals(counted + 1, server.node(f).versionChanges)
    }

    /* Two pages that name each other: the list isn't had. Fails if it is asked for as long as the server answers. */
    @Test
    fun aHistoryThatGoesRoundIsNoList() {
        repeat(4) { server.newVersion(f, "v$it".toByteArray()) }
        past.page = 2
        val fresh = phone()
        past.rounds = 20
        assertThrows(Unreachable::class.java) { fresh.versions(fresh.file()) }
        assertTrue(past.pages < 8)
    }

    /*
     * Replace and delete, where the server doesn't tell of every version: not offered, nothing deleted, and never said to be done.
     * Told of all of them, one request takes them all.
     */
    @Test
    fun nothingIsSaidToBeDeletedFromAHistoryThatIsntWhole() {
        server.newVersion(f, second)
        val kept = server.node(f).version!!.id
        val fresh = phone()
        val asked = shownChanges(server.node(f).versionChanges - 1)
        fun deletes() = synchronized(server.requests) { server.requests.filter { it.startsWith("DELETE") } }
        past.whole = false
        assertFalse(ImageClean.mayReplaceOriginal(fresh.versionsNow(fresh.file())))
        val history = VaultHistory(fresh, fresh.file())
        assertEquals(HistoryPurge.NOT_YOURS, history.purgeAfterSave(kept, asked) { true })
        assertEquals(emptyList<String>(), deletes())
        // A server that doesn't count them is one from before the delete, and never says that some are somebody else's.
        past.whole = true
        past.counts = false
        assertEquals(HistoryPurge.UNSUPPORTED, history.purgeAfterSave(kept, asked) { true })
        assertEquals(emptyList<String>(), deletes())
        past.counts = true
        assertTrue(ImageClean.mayReplaceOriginal(fresh.versionsNow(fresh.file())))
        assertEquals(HistoryPurge.DELETED, history.purgeAfterSave(kept, asked) { true })
        assertEquals(listOf(kept), server.node(f).versions.map { it.id })
        assertEquals(1, deletes().size)
    }
}
