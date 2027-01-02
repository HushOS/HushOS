package com.hushos.app.data.account

import com.hushos.app.data.WebFixture
import com.hushos.core.IdentityEnvelope
import com.hushos.core.base64urlDecode
import com.hushos.core.identityComplete
import com.hushos.core.identityCreate
import com.hushos.core.identityOpen
import com.hushos.core.identitySucceed
import com.hushos.core.identityUpgradeV3
import com.hushos.core.identityVerifyKeys
import com.hushos.core.ownIdentitySucceed
import com.hushos.core.publicIdentity
import com.hushos.core.randomBytes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.json.JSONObject
import org.junit.Test
import java.io.File
import java.nio.file.Files

/*
 * The upgrade on unlock (docs/identity-pq-design.md 2): a version 1 identity becomes version 2 with the same X25519,
 * Ed25519 and ML-KEM keys and key version before anything is signed; two devices upgrading at once end with one
 * identity; a device that has seen version 2 never opens (or upgrades) the version 1 form again. The identities are
 * the web's fixture: a version 1 identity and the web's own upgrade of it.
 */
class OwnIdentityTest {
    private val upgrade = WebFixture.json.getJSONObject("upgrade")
    private val userId = upgrade.getString("userId")
    private val accountKey = base64urlDecode(upgrade.getString("accountKey"))
    private val legacy = WebFixture.identity(upgrade.getJSONObject("legacy"))
    private val webUpgrade = WebFixture.identity(upgrade.getJSONObject("upgraded"))
    private val marks = SettingsMark(Files.createTempDirectory("marks").resolve("marks").toFile(), SettingsMarkTest.keys(7))

    private class Server(var current: IdentityEnvelope, val conflict: IdentityEnvelope? = null) {
        val stored = ArrayList<IdentityEnvelope>()
        fun store(next: IdentityEnvelope): IdentityEnvelope {
            stored.add(next)
            // Another device got there first: the server keeps its identity and answers 409.
            conflict?.let { current = it; throw AuthFailure("stale", 409) }
            current = next
            return next
        }
    }

    private fun open(server: Server, upgraded: () -> Unit = {}) =
        openOwnIdentity(userId, accountKey, marks, served = { server.current }, store = server::store, upgraded = upgraded).keys

    @Test
    fun aVersionOneIdentityIsUpgradedWithItsOwnKeysAndAKeysStatementThatHolds() {
        val server = Server(legacy)
        var told = 0
        val opened = open(server) { told++ }
        val sent = server.stored.single()
        assertEquals(2u, sent.version)
        // The same keys and key version: file signatures keep verifying, and the server refuses anything else.
        assertEquals(legacy.keyVersion, sent.keyVersion)
        assertEquals(legacy.encryptionPublicKey, sent.encryptionPublicKey)
        assertEquals(legacy.signingPublicKey, sent.signingPublicKey)
        assertEquals(legacy.kem!!.publicKey, sent.kem!!.publicKey)
        // Version 2 carries no KEM binding; the keys statement replaces it, and holds under both halves.
        assertNull(sent.kem!!.signature)
        assertTrue(identityVerifyKeys(userId, publicIdentity(sent)))
        assertEquals(2u, opened.identityVersion)
        assertEquals(sent.mlDsa!!.publicKey, opened.mlDsaPublicKey)
        assertEquals(1, told)
        // Another device that does it at the same time makes the same key.
        assertEquals(opened.mlDsaPublicKey, identityComplete(userId, accountKey, legacy).mlDsa!!.publicKey)
        // What went over the wire is what the server's schema takes: no binding on a version 2 KEM half.
        val wire = Auth.json(sent)
        assertFalse(wire.getJSONObject("kem").has("signature"))
        assertEquals(sent, Auth.identityEnvelope(wire))
        // The version 1 form keeps its binding when it is rewrapped (the history, a master-key rotation).
        assertTrue(Auth.json(legacy).getJSONObject("kem").has("signature"))
        assertEquals(legacy, Auth.identityEnvelope(Auth.json(legacy)))
    }

    @Test
    fun aDeviceThatLostTheRaceAdoptsTheIdentityTheOtherOneStored() {
        val server = Server(legacy, conflict = webUpgrade)
        var told = 0
        val opened = open(server) { told++ }
        // This device made its own ML-DSA key and offered it; the server kept the other device's, and that one is used.
        assertNotEquals(webUpgrade.mlDsa!!.publicKey, server.stored.single().mlDsa!!.publicKey)
        assertEquals(webUpgrade.mlDsa!!.publicKey, opened.mlDsaPublicKey)
        assertEquals(0, told)
    }

    @Test
    fun anIdentityAlreadyUpgradedIsOpenedAsItIs() {
        val server = Server(webUpgrade)
        assertEquals(webUpgrade.mlDsa!!.publicKey, open(server).mlDsaPublicKey)
        assertTrue(server.stored.isEmpty())
    }

    @Test
    fun afterSeeingVersionTwoTheVersionOneFormIsRefusedAndNoSecondMlDsaKeyIsMade() {
        open(Server(webUpgrade))
        val rolledBack = Server(legacy)
        assertThrows(IdentityRolledBack::class.java) { open(rolledBack) }
        assertTrue(rolledBack.stored.isEmpty())
    }

    @Test
    fun aServerThatAnswersTheUpgradeWithTheOldFormIsNotTakenAsUpgraded() {
        val server = object {
            val stored = ArrayList<IdentityEnvelope>()
        }
        val refused = assertThrows(AuthFailure::class.java) {
            openOwnIdentity(userId, accountKey, marks, served = { legacy }, store = { server.stored.add(it); legacy })
        }
        assertEquals("Your keys could not be upgraded. Try again.", refused.message)
        // Nothing was marked as seen at version 2, and a later honest upgrade still works.
        assertEquals(2u, open(Server(legacy)).identityVersion)
    }

    @Test
    fun aFailedUpgradeOtherThanAConflictStopsBeforeAnythingIsSigned() {
        // Were it handled as a 409, the identity served next (another device's upgrade) would be read and adopted.
        var reads = 0
        var told = 0
        val failure = AuthFailure("Update HushOS to save changes", 400)
        val thrown = assertThrows(AuthFailure::class.java) {
            openOwnIdentity(userId, accountKey, marks, served = { if (reads++ == 0) legacy else webUpgrade }, store = { throw failure }, upgraded = { told++ })
        }
        assertSame(failure, thrown)
        assertEquals("the identity is not read again", 1, reads)
        assertEquals(0, told)
        // Nothing was adopted: the version 1 form still opens (and upgrades) afterwards.
        assertEquals(2u, open(Server(legacy)).identityVersion)
    }

    /* A version 1 form of a version 2 identity: the same keys without ML-DSA or the keys statement. */
    private fun versionOne(envelope: IdentityEnvelope) =
        envelope.copy(version = 1u, mlDsa = null, keysSignature = null, kem = envelope.kem?.copy(signature = null))

    @Test
    fun anIdentityAdoptedFromAConflictIsHeldToTheMarks() {
        val root = randomBytes(32u)
        val current = identityCreate(userId, root, 3uL)
        // This device opened the version 1 identity at key version 3 before the release.
        marks.recordIdentity(userId, 3uL, 1u)
        // The re-read after the 409 hands back a version 2 identity of the account at an older key version.
        val older = identityCreate(userId, root, 2uL)
        val rolledBack = Server(versionOne(current), conflict = older)
        assertThrows(IdentityRolledBack::class.java) {
            openOwnIdentity(userId, root, marks, served = { rolledBack.current }, store = rolledBack::store)
        }
        // An honest race: the winner is adopted, and the version 1 form served next is refused, never upgraded again.
        val raced = Server(versionOne(current), conflict = current)
        assertEquals(current.mlDsa!!.publicKey, openOwnIdentity(userId, root, marks, served = { raced.current }, store = raced::store).keys.mlDsaPublicKey)
        val next = Server(versionOne(current))
        assertThrows(IdentityRolledBack::class.java) { openOwnIdentity(userId, root, marks, served = { next.current }, store = next::store) }
        assertTrue(next.stored.isEmpty())
    }

    @Test
    fun aSuccessionIsSignedOnlyOverTheIdentityThisDeviceOpened() {
        val root = randomBytes(32u)
        val first = identityCreate(userId, root, 1uL)
        val second = identitySucceed(userId, root, first).identity
        val opened = identityOpen(userId, root, second)
        // The identity it opened, served as it is: the succession goes ahead, from those keys.
        val succession = succeedOwnIdentity(userId, root, opened, second)
        assertTrue(succession.identity.keyVersion > second.keyVersion)
        assertNotEquals(second.signingPublicKey, succession.identity.signingPublicKey)
        // The identity the account replaced, served again: it opens under the same root, but is not the one opened.
        assertThrows(IdentityMoved::class.java) { succeedOwnIdentity(userId, root, opened, first) }
        // Any one of the four keys, the key version or the identity version other than the opened identity's.
        val other = identityCreate(userId, root, 2uL)
        for (served in listOf(
            second.copy(encryptionPublicKey = other.encryptionPublicKey),
            second.copy(signingPublicKey = other.signingPublicKey),
            second.copy(mlDsa = other.mlDsa),
            second.copy(kem = other.kem),
            second.copy(keyVersion = second.keyVersion + 1uL),
            versionOne(second),
        )) assertThrows(IdentityMoved::class.java) { succeedOwnIdentity(userId, root, opened, served) }
    }

    /* A version 3 identity (the web's fixture) is this account's own like any other: opened, sent as it is, replaced by another. */
    @Test
    fun aVersionThreeIdentityIsOpenedAsServedAndReplacedByAnother() {
        val fixture = JSONObject(File("../../../crates/hushos-core/fixtures/web-identity-v3.json").readText())
        val (maya, root) = fixture.getString("userId") to base64urlDecode(fixture.getString("accountKey"))
        fun envelope(name: String) = WebFixture.identity(fixture.getJSONObject("envelopes").getJSONObject(name))
        val (before, now) = envelope("second") to envelope("third")
        fun open(served: IdentityEnvelope) = openOwnIdentity(maya, root, marks, served = { served }, store = { error("Nothing to store.") }).keys
        assertEquals(2u, open(before).identityVersion)
        val opened = open(now)
        assertEquals(3u, opened.identityVersion)
        assertTrue(isOpened(opened, now))
        // What goes over the wire (a new account key rewraps it) reads back whole.
        assertEquals(now, Auth.identityEnvelope(Auth.json(now)))
        // The version 2 one before it is not taken again.
        assertThrows(IdentityRolledBack::class.java) { open(before) }
        // Nor another version 2 one with as high a key version.
        val beside = identitySucceed(maya, root, before).identity
        assertEquals(now.keyVersion, beside.keyVersion)
        assertThrows(IdentityRolledBack::class.java) { open(beside) }
        val next = succeedOwnIdentity(maya, root, opened, now)
        assertEquals(3u, next.identity.version)
        assertEquals(now.keyVersion + 1uL, next.identity.keyVersion)
        assertNotEquals(now.signingPublicKey, next.identity.signingPublicKey)
        assertEquals(3u, open(next.identity).identityVersion)
    }

    @Test
    fun theOwnWordsAreOverTheFourKeysTheDeviceOpened() {
        val share = WebFixture.json.getJSONObject("share")
        val account = WebFixture.json.getJSONObject("account")
        val keys = identityOpen(account.getString("userId"), base64urlDecode(account.getString("accountKey")), WebFixture.identity(share.getJSONObject("identity")))
        assertEquals(WebFixture.json.getJSONObject("fingerprints").getString("identity"), ownFingerprint(keys))
    }

    /*
     * The cases the web's tests read too (crates/hushos-core/fixtures/own-identity-cases.json), with real keys: which identity
     * this device ends with, whatever the server answers, and what it was sent for it.
     */
    @Test
    fun opensWhatEveryAppOpens() {
        val root = randomBytes(32u)
        val elsewhere = identityCreate(userId, root, 3uL)
        val completed = identityComplete(userId, root, versionOne(elsewhere))
        val larger = identityUpgradeV3(userId, root, completed).identity
        val made = mapOf(
            "first" to versionOne(elsewhere), "completed" to completed, "completed elsewhere" to elsewhere, "larger" to larger,
            "older" to identityCreate(userId, root, 2uL), "replaced" to identityCreate(userId, root, 4uL),
            "larger, then replaced" to ownIdentitySucceed(userId, root, larger).identity,
        )
        val cases = JSONObject(File("../../../crates/hushos-core/fixtures/own-identity-cases.json").readText())
        for (name in cases.getJSONObject("identities").keys()) cases.getJSONObject("identities").getJSONObject(name).let {
            assertEquals(name, it.getInt("version") to it.getInt("keyVersion"), made.getValue(name).version.toInt() to made.getValue(name).keyVersion.toInt())
        }
        fun publics(of: IdentityEnvelope?) = of?.let { listOf(it.version, it.keyVersion, it.encryptionPublicKey, it.signingPublicKey, it.mlDsa?.publicKey, it.kem?.publicKey) }
        fun refused(status: Any?): Nothing = throw (status as? Int)?.let { AuthFailure("refused", it) } ?: AuthUnreachable()
        val rows = cases.getJSONArray("openings")
        for (row in (0 until rows.length()).map(rows::getJSONObject)) {
            val case = row.getString("name")
            val marks = SettingsMark(Files.createTempDirectory("marks").resolve("marks").toFile(), SettingsMarkTest.keys(7))
            fun JSONObject.raise() { if (getLong("keyVersion") > 0) marks.recordIdentity(userId, getLong("keyVersion").toULong(), getInt("identityVersion").toUInt()) }
            row.getJSONObject("marks").raise()
            var reads = 0
            var asked = false
            val sent = ArrayList<String>()
            val served = {
                val now = row.getJSONArray("reads").let { if (reads < it.length()) it.opt(reads++) else error("$case: asked once too often") }
                made[now as? String] ?: refused(null)
            }
            val open = runCatching {
                val first = openOwnIdentity(userId, root, marks, served, store = {
                    sent.add("completed")
                    assertEquals(case, publics(completed), publics(it))
                    made[row.opt("completed") as? String] ?: refused(row.opt("completed"))
                })
                largerIdentity(userId, AccountKey(root, 1uL), marks, first, served = served,
                    takes = { asked = true; if (row.isNull("takes")) refused(null) else row.getBoolean("takes") },
                    make = {
                        row.optJSONObject("seenMeanwhile")?.raise()
                        if (!row.optBoolean("makes", true)) error("no memory")
                        identityUpgradeV3(userId, root, it)
                    },
                    store = {
                        sent.add("larger")
                        assertEquals(case, publics(larger), publics(it.identity))
                        if (row.opt("upgraded") != 200) refused(row.opt("upgraded"))
                    }) ?: first
            }.getOrNull()
            assertEquals(case, publics(made[row.opt("opens") as? String]), publics(open?.envelope))
            assertEquals(case, open?.envelope?.let { publics(it)!!.drop(2) }, open?.keys?.run { listOf(encryptionPublicKey, signingPublicKey, mlDsaPublicKey, kemPublicKey) })
            assertEquals(case, row.getJSONArray("sends").let { list -> (0 until list.length()).map(list::getString) }, sent)
            assertEquals(case, row.getJSONArray("reads").length(), reads)
            // One that isn't opened at all is never asked about here: the web asks beside the opening.
            if (open != null) assertEquals(case, row.getBoolean("asks"), asked)
            val after = row.getJSONObject("marksAfter")
            assertEquals(case, after.getLong("keyVersion").toULong() to after.getLong("identityVersion").toULong(), marks.read(userId).run { identity to identityVersion })
        }
    }

    /* Keys that don't read back from what would be sent are never sent: the server can't see into the sealed halves, and the account would open nowhere. */
    @Test
    fun keysThatDontReadBackAsMadeAreNeverSent() {
        val root = randomBytes(32u)
        val now = identityCreate(userId, root, 1uL)
        var sent = 0
        val stays = largerIdentity(userId, AccountKey(root, 1uL), marks, OpenIdentity(identityOpen(userId, root, now), now), takes = { true },
            make = { identityUpgradeV3(userId, root, it).run { copy(identity = identity.copy(kem = identity.kem!!.copy(signature = "lost on the way"))) } },
            store = { sent++ }, served = { now })
        assertNull(stays)
        assertEquals(0, sent)
    }

    /* Another of this phone's vaults opened newer keys while the server was asked: these aren't kept, though it takes no larger ones. */
    @Test
    fun keysThisPhoneHasMovedOnFromAreNotKept() {
        val root = randomBytes(32u)
        val now = identityCreate(userId, root, 1uL)
        assertThrows(IdentityRolledBack::class.java) {
            largerIdentity(userId, AccountKey(root, 1uL), marks, OpenIdentity(identityOpen(userId, root, now), now),
                takes = { marks.recordIdentity(userId, 2uL, 3u); false }, store = { error("nothing is sent") }, served = { now })
        }
    }

    /* The session ended, or the phone was locked, while the server was asked or had them: nothing of this unlock is sent, or used, after it. */
    @Test
    fun nothingIsSentOrUsedOnceTheUnlockIsOver() {
        val root = randomBytes(32u)
        val now = identityCreate(userId, root, 1uL)
        for (endsAfter in listOf("asked", "sent")) {
            var over = false
            val done = ArrayList<String>()
            assertThrows(endsAfter, com.hushos.app.data.vault.SessionEnded::class.java) {
                largerIdentity(userId, AccountKey(root, 1uL), marks, OpenIdentity(identityOpen(userId, root, now), now),
                    takes = { done += "asked"; over = endsAfter == "asked"; true }, store = { done += "sent"; over = true },
                    served = { done += "read"; now }, stands = { if (over) throw com.hushos.app.data.vault.SessionEnded() })
            }
            assertEquals(endsAfter, done.last())
        }
    }
}
