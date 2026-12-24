package com.hushos.app.data.trust

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.TestPins
import com.hushos.app.data.WebFixture
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.granteeSealer
import com.hushos.app.data.vault.planReseal
import com.hushos.core.PinTrust
import com.hushos.core.ReplacedKeys
import com.hushos.core.SealTo
import com.hushos.core.ShareContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.identityOpen
import com.hushos.core.identityOpenV3
import com.hushos.core.keyDigest
import com.hushos.core.shareSealTo
import org.json.JSONArray
import org.json.JSONObject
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
import java.io.File
import java.util.UUID

/*
 * A contact's own upgrade to larger keys (docs/identity-v3-design.md 2), through the real Vault over the web's identities
 * (crates/hushos-core/fixtures/web-identity-v3.json): somebody whose words were compared stays Verified with nobody
 * comparing them again, followed on sight without a word; a server that lies about any part of it moves no pin and gets
 * nothing sealed. The web's twin is contacts.upgrade.test.ts.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UpgradedContactTest {
    private val fixture = JSONObject(File("../../../crates/hushos-core/fixtures/web-identity-v3.json").readText())
    private val maya = fixture.getString("userId")
    private val server = FakeDrive()
    private lateinit var vault: Vault

    @Before
    fun signIn() {
        val context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("upgraded-contact-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
    }

    @After
    fun close() = server.close()

    private fun link(name: String) = fixture.getJSONObject("links").getJSONObject(name)

    /* Maya as the server serves her at one of her identities, with the link of an upgrade beside it. */
    private fun maya(identity: String, upgrade: String? = null): Contact {
        val json = JSONObject(fixture.getJSONObject("identities").getJSONObject(identity).toString())
        json.put("identityVersion", if (identity == "first" || identity == "second") 2 else 3)
        upgrade?.let { json.put("upgrade", link(it)) }
        return Contact(maya, "Maya Lind", "maya@example.com", ServedIdentity.from(json))
    }

    private fun ServedIdentity.replaced() = ReplacedKeys(keyVersion!!, signingPublicKey, keyDigest(base64urlDecode(mlDsaPublicKey!!)))
    private fun stored() = server.settings().pinOf(maya)

    /* Whether something is sealed to Maya, and to which keys; not the person's own act unless `follow`. */
    private fun sealedTo(contact: Contact, follow: Boolean = false): Pair<String, String> =
        vault.trustGrantee(contact, follow).let { base64urlEncode(it.encryptionPublicKey) to base64urlEncode(it.kemPublicKey) }

    /* Her keys from before the upgrade, checked (or first-seen) and used once, so this phone's guard holds them. */
    private fun known(verified: Boolean = true) {
        server.editSettings { it.pin(maya("second").pin(verified = verified, firstSeen = "added")) }
        sealedTo(maya("second"))
    }

    @Test
    fun aCheckedContactStaysVerifiedOnSightAndIsToldToNobody() {
        known()
        val now = maya("third", upgrade = "upgrade")
        assertEquals(now.encryptionPublicKey to now.served.kemPublicKey, sealedTo(now))
        val pin = stored()!!
        assertEquals(PinTrust.VERIFIED, pin.trust)
        assertEquals(now.commitment, pin.commitment)
        assertNotNull(pin.keysUpgradedAt)
        assertNotNull(pin.keysChangedAt)
        assertNull("People would say she replaced her keys", pin.keysReplacedAt)
        // The signing key is the one she keeps; the identity it was part of is noted.
        assertEquals(emptyList<String>(), pin.previousSigningKeys)
        assertEquals(listOf(maya("second").served.replaced()), pin.replacedKeys)
        assertTrue(pin.resealShares)
        assertTrue(vault.guard.entry(maya)!!.verified)
        assertTrue("the server was asked whom this phone pinned", server.requests.none { it.contains("succession") })
    }

    @Test
    fun aFirstSeenContactFollowsAndStaysFirstSeen() {
        known(verified = false)
        sealedTo(maya("third", upgrade = "upgrade"))
        assertEquals(PinTrust.SEEN, stored()!!.trust)
        assertEquals(maya("third").commitment, stored()!!.commitment)
    }

    @Test
    fun aServerThatLiesAboutTheUpgradeMovesNothingAndGetsNothingSealed() {
        known()
        val pinned = stored()
        val hers = maya("third", upgrade = "upgrade").served
        val planted = maya("stranger", upgrade = "strangerUpgrade").served
        val lies = mapOf(
            "no link" to hers.copy(upgrade = null),
            "its own keys and its own link" to planted,
            "its own keys beside her link" to planted.copy(upgrade = hers.upgrade),
            "its own ML-KEM key in her identity" to hers.copy(kemPublicKey = planted.kemPublicKey),
            "its own ML-DSA key in her identity" to hers.copy(mlDsaPublicKey = planted.mlDsaPublicKey),
            "her larger keys, called version 1" to hers.copy(identityVersion = 1),
            "a link under another version" to hers.copy(upgrade = hers.upgrade!!.copy(newKeyVersion = 9uL)),
        )
        fun asked() = server.requests.count { it.contains("succession") }
        for ((lie, served) in lies) {
            val before = asked()
            assertThrows(lie, Exception::class.java) { sealedTo(Contact(maya, "Maya Lind", "maya@example.com", served)) }
            assertEquals(lie, pinned, stored())
            // A link that came and doesn't hold is no reason to ask for the rest: that says whom this phone pinned.
            if (served.upgrade != null) assertEquals(lie, before, asked())
        }
        // And back to the smaller keys once the larger ones are held.
        sealedTo(maya("third", upgrade = "upgrade"))
        assertThrows(AccountChanged::class.java) { sealedTo(maya("second")) }
    }

    @Test
    fun aReplacementAfterItWaitsForThePersonsActAndIsSaid() {
        known()
        sealedTo(maya("third", upgrade = "upgrade"))
        server.succession = JSONArray().put(link("succession")).put(link("upgrade")).put(link("replacement"))
        assertThrows(Exception::class.java) { sealedTo(maya("fourth", upgrade = "upgrade")) }
        assertEquals(maya("fourth").encryptionPublicKey, sealedTo(maya("fourth", upgrade = "upgrade"), follow = true).first)
        val pin = stored()!!
        assertEquals(PinTrust.VERIFIED, pin.trust)
        assertNotNull(pin.keysReplacedAt)
        assertEquals(listOf(maya("second").served.replaced(), maya("third").served.replaced()), pin.replacedKeys)
        assertEquals(listOf(maya("third").signingPublicKey), pin.previousSigningKeys)
    }

    @Test
    fun withContactsFullTheUpgradeIsUsedAndSavedOnceThereIsRoom() {
        known()
        server.editSettings { it.json.put("padding", "x".repeat(Settings.MAX_BYTES - it.bytes() - 40)) }
        val before = stored()
        val now = maya("third", upgrade = "upgrade")
        assertEquals(now.encryptionPublicKey, sealedTo(now).first)
        // For each further item the settings are read to judge by, and not a second time to fail at saving it again.
        val reads = server.settingsGets.get()
        repeat(3) { sealedTo(now) }
        assertEquals(reads + 3, server.settingsGets.get())
        assertEquals(before, stored())
        // Room again: followed.
        server.editSettings { it.json.remove("padding") }
        sealedTo(now)
        assertEquals(now.commitment, stored()!!.commitment)
        assertEquals(PinTrust.VERIFIED, stored()!!.trust)
    }

    @Test
    fun someoneRemovedWhoUpgradedSinceIsNewAgainAndNotAChange() {
        known()
        server.editSettings { it.unpin(maya) }
        fun standing(contact: Contact) = GuardTurn.run { vault.stand(contact, act = false, follow = false) }
        assertTrue(standing(maya("third", upgrade = "upgrade")) is Standing.New)
        assertTrue(standing(maya("third")) is Standing.Changed)
        assertTrue(standing(maya("stranger", upgrade = "strangerUpgrade")) is Standing.Changed)
    }

    @Test
    fun aPinFromBeforeMlDsaFollowsToFirstSeenOnly() {
        val legacy = TestPins.preRelease(maya("second").pin(verified = true, firstSeen = null))
        server.editSettings { it.pin(legacy) }
        assertThrows(Exception::class.java) { sealedTo(maya("stranger", upgrade = "strangerUpgrade")) }
        assertEquals(legacy, stored())
        // Called version 1 by the server, with all four keys beside it.
        val one = maya("third", upgrade = "upgrade").served.copy(identityVersion = 1)
        assertThrows(Exception::class.java) { sealedTo(Contact(maya, "Maya Lind", "maya@example.com", one)) }
        assertEquals(legacy, stored())
        val now = maya("third", upgrade = "upgrade")
        assertEquals(now.encryptionPublicKey, sealedTo(now).first)
        assertEquals(PinTrust.SEEN, stored()!!.trust)
        assertNotNull(stored()!!.keysUpgradedAt)
        assertTrue("what was shared with her is still sealed to the old keys", stored()!!.resealShares)
    }

    @Test
    fun keysAcceptedWithNoLinkToThemNoteTheOnesTheyLeave() {
        known()
        sealedTo(maya("third", upgrade = "upgrade"))
        // Her words compared again, over keys no link leads to: accepted by the person's act alone.
        vault.theyMatch(Lookup(maya("fourth"), pinned = stored(), changed = true))
        val pin = stored()!!
        assertEquals(maya("fourth").commitment, pin.commitment)
        assertEquals(listOf(maya("second").served.replaced(), maya("third").served.replaced()), pin.replacedKeys)
    }

    @Test
    fun wordsCanBeComparedOverLargerKeysOnlyWhereTheyWereStatedTogether() {
        val hers = maya("third")
        assertTrue(hers.upgraded)
        for (served in listOf(
            hers.served.copy(kemPublicKey = maya("stranger").served.kemPublicKey),
            hers.served.copy(mlDsaPublicKey = maya("stranger").served.mlDsaPublicKey),
        )) assertFalse(hers.copy(served = served).upgraded)
    }

    @Test
    fun whatThePinNotedSurvivesASaveAndTheLinkSurvivesInsideTheApp() {
        known()
        sealedTo(maya("third", upgrade = "upgrade"))
        val pin = stored()!!
        val settings = Settings.empty()
        settings.pin(pin)
        settings.pin(Settings.parse(settings.text(), 1uL).contacts.getValue(maya))
        assertEquals(pin, Settings.parse(settings.text(), 2uL).contacts.getValue(maya))
        // As the server hands the identity on inside the app: the link goes with it.
        val now = maya("third", upgrade = "upgrade").served
        assertEquals(now, ServedIdentity.from(now.toJson()))
    }

    /* Her identities, opened under her account key. */
    private val held by lazy {
        val key = base64urlDecode(fixture.getString("accountKey"))
        fun envelope(name: String) = WebFixture.identity(fixture.getJSONObject("envelopes").getJSONObject(name))
        mapOf("second" to identityOpen(maya, key, envelope("second")), "third" to identityOpenV3(maya, key, envelope("third")))
    }

    private fun person(contact: Contact) = contact.served.toJson().put("id", maya).put("name", "Maya Lind").put("email", "maya@example.com")

    /* A folder of hers, shared under one of her identities, and listed with her keys as they are now. */
    private fun shares(by: String, now: Contact, suite4: Boolean = true) {
        val folder = server.node(shared)
        val ctx = ShareContext(folder.workspaceId, shared, folder.keyEpoch.toULong(), server.userId, maya)
        val to = SealTo(server.me.keys.keyVersion, base64urlDecode(server.me.keys.encryptionPublicKey), base64urlDecode(server.me.keys.kemPublicKey!!))
        val envelope = shareSealTo(ctx, server.keyOf(shared), held.getValue(by), to)
        assertEquals(if (suite4) 4565 else 5883, envelope.size)
        server.extraRoutes = { _, segments, _, _ ->
            if (segments != listOf("drive", "shares", "received")) null
            else 200 to JSONObject().put("people", JSONArray().put(person(now))).put("shares", JSONArray().put(JSONObject()
                .put("id", UUID.randomUUID().toString()).put("workspaceId", folder.workspaceId).put("role", "viewer").put("createdAt", "2026-12-20T00:00:00Z")
                .put("keyEpoch", folder.keyEpoch).put("shareEnvelope", base64urlEncode(envelope)).put("prevShareEnvelope", JSONObject.NULL)
                .put("prevKeyEpoch", JSONObject.NULL).put("granterId", maya).put("node", folder.json())))
        }
    }

    private val shared by lazy { server.folder(server.graceRoot, "Hut weekend") }
    private fun opens() = vault.mountShares().single().root != null

    @Test
    fun whatSheSharedBeforeHerUpgradeStillOpensByTheLinkAndByNothingElse() {
        known()
        shares(by = "second", now = maya("third", upgrade = "upgrade"))
        assertTrue("her share from before is gone", opens())
        // Her pin holds the larger keys now. Without the link nothing says whose the older signature is.
        assertEquals(maya("third").commitment, stored()!!.commitment)
        shares(by = "second", now = maya("third"))
        assertFalse(opens())
        // Nor by a link that isn't hers.
        shares(by = "second", now = maya("third", upgrade = "strangerUpgrade"))
        assertFalse(opens())
        shares(by = "third", now = maya("third", upgrade = "upgrade"), suite4 = false)
        assertTrue("what she shares with the larger keys doesn't open", opens())
    }

    @Test
    fun aShareOfSomebodyTheListDoesntNameFailsTheListAndSaysNothingIsShared() {
        known()
        shares(by = "second", now = maya("second"))
        val listed = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body -> listed(method, segments, query, body)?.also { it.second.put("people", JSONArray()) } }
        assertThrows(ApiError::class.java) { vault.mountShares() }
    }

    @Test
    fun aServerFromBeforeTheListsByPersonIsAskedForItsOwn() {
        vault.addContact("grace@example.org")
        val folder = server.folder(server.graceRoot, "Plans")
        server.shareWithMe(folder)
        server.listsPeople = false
        assertEquals(listOf(folder), vault.mountShares().filter { it.root != null }.map { it.share.node.id })
    }

    /* A key change's work names people without the link of their upgrade. The server ends the share of whoever it leaves out. */
    @Test
    fun aKeyChangeKeepsSomebodyWhoUpgradedByAskingForTheirLinkOnce() {
        known()
        val sealTo = vault.granteeSealer(vault.loadSettings())
        server.succession = JSONArray().put(link("succession")).put(link("upgrade"))
        fun asked() = synchronized(server.requests) { server.requests.count { it.contains("succession") } }
        val now = maya("third")
        val to = sealTo(maya, now.served)
        assertEquals(now.encryptionPublicKey to now.served.kemPublicKey, base64urlEncode(to.encryptionPublicKey) to base64urlEncode(to.kemPublicKey))
        assertEquals(now.served.keyVersion, to.keyVersion)
        assertEquals(1, asked())
        // Sealed in the form between a version 2 and a version 3 identity, which the server asks for.
        val ctx = ShareContext(server.workspace, shared, 1uL, maya, server.userId)
        assertEquals(5045, shareSealTo(ctx, ByteArray(32) { 1 }, server.me.keys, to).size)
        // The next batch, and the next folder's walk, ask nothing more.
        sealTo(maya, now.served)
        vault.granteeSealer(vault.loadSettings())(maya, now.served)
        assertEquals(1, asked())
    }

    @Test
    fun aKeyChangeStopsWhenTheLinkCantBeAskedForAndLeavesOutWhoeverHasNone() {
        known()
        val ledger = SharingLedger(mapOf(shared to setOf(maya)), emptyMap())
        val row = JSONObject().put("id", "share-1").put("granteeUserId", maya).put("grantee", maya("third").served.toJson())
        fun plan() = planReseal(shared, listOf(row), emptyList(), ledger, vault.granteeSealer(vault.loadSettings()))
        // No answer is no verdict on her: thrown, so nothing is sent, and it is asked again next time.
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "succession") 503 to JSONObject().put("message", "down") else null }
        assertThrows(Exception::class.java) { plan() }
        server.extraRoutes = null
        server.succession = JSONArray().put(link("strangerUpgrade"))
        fun asked() = synchronized(server.requests) { server.requests.count { it.contains("succession") } }
        val before = asked()
        // Two items shared with her, and one question.
        repeat(2) { plan().let { left -> assertEquals(0 to 1, left.shares.size to left.skipped.size) } }
        assertEquals(before + 1, asked())
    }

    /* The session ends in the middle of a key change's plan. Fails if a link stays, or if she reads as somebody without keys. */
    @Test
    fun theLinksItAskedForGoWithTheSession() {
        known()
        server.succession = JSONArray().put(link("succession")).put(link("upgrade"))
        val row = JSONObject().put("id", "share-1").put("granteeUserId", maya).put("grantee", maya("third").served.toJson())
        vault.granteeSealer(vault.loadSettings())(maya, maya("third").served)
        assertEquals(1, vault.memory.upgradesAsked.size)
        val next = vault.granteeSealer(vault.loadSettings())
        vault.close()
        assertEquals(0, vault.memory.upgradesAsked.size)
        assertThrows(SessionEnded::class.java) { planReseal(shared, listOf(row), emptyList(), SharingLedger(mapOf(shared to setOf(maya)), emptyMap()), next) }
    }

    @Test
    fun aShareToSomebodyWhoUpgradedMeanwhileGoesOnceMoreToTheirNewKeys() {
        known()
        var now = maya("second")
        val sent = ArrayList<Int>()
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.takeLast(2) == listOf("contacts", "lookup"))
                200 to JSONObject().put("contact", now.served.toJson().put("userId", maya).put("name", "Maya Lind").put("email", "maya@example.com"))
            else null
        }
        val stale = 409 to JSONObject().put("code", "stale").put("message", "This changed since you last saw it.")
        server.beforeShare = { body ->
            sent.add(base64urlDecode(body.getString("shareEnvelope")).size)
            stale.takeIf { sent.last() == 4565 }
        }
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        val checked = vault.checkGrantee(stored()!!)
        // Refused with her keys as they were: said, and not sent twice.
        assertEquals("stale", assertThrows(ApiError::class.java) { vault.share(item, checked, "viewer") }.code)
        assertEquals(listOf(4565), sent)
        now = maya("third", upgrade = "upgrade")
        vault.share(item, checked, "viewer")
        assertEquals(listOf(4565, 4565, 5045), sent)
        assertEquals(listOf(maya), server.sharesSent.map { it.getString("granteeUserId") })
    }
}
