package com.hushos.app.data.trust

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.TestPins
import com.hushos.app.data.WebFixture
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.transfers.ImageClean
import com.hushos.app.data.vault.CopyRemoval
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

    /* "They don't match" looks at them once more: their own new keys are other words to compare, another account at that address is not theirs. */
    @Test
    fun onlyTheirOwnNewKeysAreNewWordsToCompare() {
        val now = maya("third", upgrade = "upgrade")
        fun moved(to: Contact) = Lookup(to, pinned = null, changed = false).movedSince(Lookup(maya("second"), pinned = null, changed = false))
        assertTrue(moved(now))
        assertFalse(moved(maya("second")))
        assertFalse(moved(Contact(UUID.randomUUID().toString(), now.name, now.email, now.served)))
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

    /* The person's own act over keys no link leads to, and over an unanswered question. Fails if one decision asks for the same links again, or takes no answer for none. */
    @Test
    fun oneDecisionAsksForTheLinksOnce() {
        known()
        fun asked() = synchronized(server.requests) { server.requests.count { it.contains("succession") } }
        server.succession = JSONArray().put(link("strangerUpgrade"))
        assertThrows(AccountChanged::class.java) { sealedTo(maya("third"), follow = true) }
        assertEquals(1, asked())
        // Her link came since: the next decision asks for itself, and finds it.
        server.succession = JSONArray().put(link("succession")).put(link("upgrade"))
        assertEquals(maya("third").encryptionPublicKey, sealedTo(maya("third"), follow = true).first)
        assertEquals(2, asked())
    }

    @Test
    fun aDecisionWithNoAnswerAboutTheLinksIsNoVerdict() {
        known()
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "succession") 503 to JSONObject().put("message", "down") else null }
        val said = assertThrows(Exception::class.java) { sealedTo(maya("third"), follow = true) }
        assertFalse("$said", said is AccountChanged)
        assertEquals(1, synchronized(server.requests) { server.requests.count { it.contains("succession") } })
    }

    /* The same with "none" from a moment ago still kept. Fails if that stands for the answer this decision didn't get. */
    @Test
    fun noneFromAnEarlierDecisionIsNoAnswerToThisOne() {
        known()
        assertThrows(Exception::class.java) { sealedTo(maya("third")) }
        assertEquals(1, vault.memory.upgradesAsked.size)
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "succession") 503 to JSONObject().put("message", "down") else null }
        val said = assertThrows(Exception::class.java) { sealedTo(maya("third"), follow = true) }
        assertFalse("$said", said is AccountChanged)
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
    private fun shares(by: String, now: Contact, bytes: Int = 4565, more: Boolean = false) {
        val folder = server.node(shared)
        val ctx = ShareContext(folder.workspaceId, shared, folder.keyEpoch.toULong(), server.userId, maya)
        val to = SealTo(server.me.keys.keyVersion, base64urlDecode(server.me.keys.encryptionPublicKey), base64urlDecode(server.me.keys.kemPublicKey!!))
        val envelope = shareSealTo(ctx, server.keyOf(shared), held.getValue(by), to)
        assertEquals(bytes, envelope.size)
        fun row(envelope: ByteArray) = JSONObject()
            .put("id", UUID.randomUUID().toString()).put("workspaceId", folder.workspaceId).put("role", "viewer").put("createdAt", "2026-12-20T00:00:00Z")
            .put("keyEpoch", folder.keyEpoch).put("shareEnvelope", base64urlEncode(envelope)).put("prevShareEnvelope", JSONObject.NULL)
            .put("prevKeyEpoch", JSONObject.NULL).put("granterId", maya).put("node", folder.json())
        val rows = JSONArray().put(row(envelope)).apply { if (more) put(row(envelope.copyOf().also { it.fill(0, it.size - 20) })) }
        server.extraRoutes = { _, segments, _, _ ->
            if (segments != listOf("drive", "shares", "received")) null
            else 200 to JSONObject().put("people", JSONArray().put(person(now))).put("shares", rows)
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
        shares(by = "third", now = maya("third", upgrade = "upgrade"), bytes = 5883)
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

    /* Fails if either list is left unread, or if any other failure is taken for "I don't have that list". */
    @Test
    fun aServerFromBeforeTheListsByPersonIsAskedForItsOwn() {
        vault.addContact("grace@example.org")
        val folder = server.folder(server.graceRoot, "Plans")
        server.shareWithMe(folder)
        server.listsPeople = false
        assertEquals(listOf(folder), vault.mountShares().filter { it.root != null }.map { it.share.node.id })
        assertEquals(emptyList<SharedByMe>(), vault.sharedByMe())
        fun older() = synchronized(server.requests) { server.requests.count { it.endsWith("/drive/shares") || it.endsWith("/shares/mine") } }
        val asked = older()
        assertTrue(asked > 1)
        for (answer in listOf(501 to JSONObject().put("message", "Not implemented"), 404 to JSONObject().put("message", "Not found"), 503 to JSONObject().put("message", "down"))) {
            server.extraRoutes = { _, segments, _, _ -> answer.takeIf { segments.takeLast(2).let { it == listOf("shares", "received") || it == listOf("shares", "given") } } }
            assertThrows("$answer", Exception::class.java) { vault.mountShares() }
            assertThrows("$answer", Exception::class.java) { vault.sharedByMe() }
        }
        assertEquals(asked, older())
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
        // A link that came is an answer, and stands for the session.
        vault.memory.clock = { System.currentTimeMillis() + 3_600_000 }
        plan()
        assertEquals(before + 1, asked())
    }

    /* Her new keys are served a moment before the link to them. Fails if "there is none" stands for the whole session, or a link found is asked for again. */
    @Test
    fun aLinkThatComesAfterTheKeysIsFoundInTheSameSession() {
        known()
        var now = 1_000_000L
        vault.memory.clock = { now }
        val row = JSONObject().put("id", "share-1").put("granteeUserId", maya).put("grantee", maya("third").served.toJson())
        fun kept() = planReseal(shared, listOf(row), emptyList(), SharingLedger(mapOf(shared to setOf(maya)), emptyMap()), vault.granteeSealer(vault.loadSettings())).shares.size
        fun asked() = synchronized(server.requests) { server.requests.count { it.contains("succession") } }
        server.succession = JSONArray()
        assertEquals(0, kept())
        server.succession = JSONArray().put(link("succession")).put(link("upgrade"))
        now += 9_999
        assertEquals(0 to 1, kept() to asked())
        now += 1
        assertEquals(1 to 2, kept() to asked())
        // Followed to: her pin holds them now, and what was found is kept.
        now += 3_600_000
        assertEquals(1 to 2, kept() to asked())
    }

    /*
     * A folder shared with her gets new keys after her upgrade, and the question for her link comes back as a server error, as a
     * page that isn't HushOS's (a Wi-Fi's), or with a link this app can't read. Nothing is sent, her share stays, and the next
     * try carries it. Fails if any of these is read as "there is none", or is still remembered as that.
     */
    @Test
    fun aKeyChangeWaitsForAnAnswerAboutSomebodysKeys() {
        known()
        var now = maya("second")
        val unread = JSONObject().put("links", JSONArray().put(JSONObject().put("kind", "later")))
        var links: Pair<Int, JSONObject>? = null
        server.extraRoutes = { method, segments, _, _ ->
            when {
                method == "POST" && segments.takeLast(2) == listOf("contacts", "lookup") ->
                    200 to JSONObject().put("contact", now.served.toJson().put("userId", maya).put("name", "Maya Lind").put("email", "maya@example.com"))
                segments.lastOrNull() == "succession" -> links
                else -> null
            }
        }
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        val made = vault.share(item, vault.checkGrantee(stored()!!), "viewer").share.id
        now = maya("third")
        server.rotationShares[folder] = mutableListOf(JSONObject().put("id", made).put("granteeUserId", maya).put("grantee", now.served.toJson()))
        for (answer in listOf(503 to JSONObject().put("message", "down"), 200 to JSONObject(), 200 to unread)) {
            links = answer
            assertThrows("$answer", Exception::class.java) { vault.rotate(vault.item(folder) ?: vault.resolve(folder)) }
            assertEquals("$answer", 0, server.rotationBatches.size)
        }
        links = 200 to JSONObject().put("links", JSONArray().put(link("succession")).put(link("upgrade")))
        assertEquals(emptyList<String>(), vault.rotate(vault.item(folder) ?: vault.resolve(folder)).skipped)
        val (envelope, epoch) = server.sharesNow.getValue(made)
        assertEquals(5045 to server.node(folder).keyEpoch, base64urlDecode(envelope).size to epoch)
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

    /* What the server tells of her, then no answer at all (null); the size of each share sent; and a server that takes only her new form. */
    private fun upgradesMeanwhile(now: () -> Contact?): MutableList<Int> {
        val sent = java.util.concurrent.CopyOnWriteArrayList<Int>()
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.takeLast(2) == listOf("contacts", "lookup"))
                now()?.let { now -> 200 to JSONObject().put("contact", now.served.toJson().put("userId", maya).put("name", "Maya Lind").put("email", "maya@example.com")) }
                    ?: (503 to JSONObject().put("message", "down"))
            else null
        }
        val stale = 409 to JSONObject().put("code", "stale").put("message", "This changed since you last saw it.")
        server.beforeShare = { body ->
            sent.add(base64urlDecode(body.getString("shareEnvelope")).size)
            stale.takeIf { sent.last() == 4565 }
        }
        return sent
    }

    @Test
    fun aShareToSomebodyWhoUpgradedMeanwhileGoesOnceMoreToTheirNewKeys() {
        known()
        var now = maya("second")
        val sent = upgradesMeanwhile { now }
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

    /*
     * This account upgraded on another device while this phone is open: its signing key stays, so nothing refuses the phone's
     * writes and says so. A share goes again under the new keys. Fails if it stays refused.
     */
    @Test
    fun aShareAfterThisAccountUpgradedElsewhereGoesOnceMoreUnderItsNewKeys() {
        known()
        val sent = upgradesMeanwhile { maya("second") }
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        val checked = vault.checkGrantee(stored()!!)
        server.upgradeMyKeys()
        vault.share(item, checked, "viewer")
        assertEquals(listOf(4565, 5883), sent)
    }

    /* Nor does a pass over its shares, or a key change, seal under the keys from before, which the server doesn't take. */
    @Test
    fun whatItSharedIsSealedAgainUnderKeysThisAccountGotElsewhere() {
        known()
        upgradesMeanwhile { maya("second") }
        server.beforeShare = null
        val folder = server.folder(server.root, "Trip")
        val made = vault.share(vault.list(server.root, server.workspace).rows.single { it.id == folder }, vault.checkGrantee(stored()!!), "viewer").share.id
        val other = Vault(RuntimeEnvironment.getApplication(), DriveApi(Shared.session(RuntimeEnvironment.getApplication())!!))
        other.identityKeys()
        server.upgradeMyKeys()
        val lookups = server.extraRoutes!!
        val resealed = java.util.concurrent.CopyOnWriteArrayList<Int>()
        server.extraRoutes = { method, segments, query, body ->
            if (method == "PUT" && segments == listOf("drive", "shares", made, "envelope"))
                (200 to JSONObject()).also { resealed.add(base64urlDecode(body.getString("shareEnvelope")).size) }
            else lookups(method, segments, query, body)
        }
        assertEquals(1, vault.resealLedgerShares().done)
        assertEquals(listOf(5883), resealed)
        server.rotationShares[folder] = mutableListOf(JSONObject().put("id", made).put("granteeUserId", maya).put("grantee", maya("second").served.toJson()))
        assertEquals(emptyList<String>(), other.rotate(other.resolve(folder)).skipped)
        val (envelope, epoch) = server.sharesNow.getValue(made)
        assertEquals(5883 to server.node(folder).keyEpoch, base64urlDecode(envelope).size to epoch)
    }

    /*
     * The upgrade elsewhere lands while a key change is under way, and the server refuses what was sealed under the keys from
     * before. Fails if the change goes on with those, or stops there.
     */
    @Test
    fun aKeyChangeThisAccountUpgradesDuringGoesOnWithItsNewKeys() {
        known()
        upgradesMeanwhile { maya("second") }
        server.beforeShare = null
        val folder = server.folder(server.root, "Trip")
        val made = vault.share(vault.list(server.root, server.workspace).rows.single { it.id == folder }, vault.checkGrantee(stored()!!), "viewer").share.id
        server.rotationShares[folder] = mutableListOf(JSONObject().put("id", made).put("granteeUserId", maya).put("grantee", maya("second").served.toJson()))
        server.refuses = setOf(folder)
        server.beforeRotationSend = { if (server.me.keys.identityVersion == 2u) server.upgradeMyKeys() else server.refuses = emptySet() }
        vault.rotate(vault.resolve(folder))
        val (envelope, epoch) = server.sharesNow.getValue(made)
        assertEquals(5883 to server.node(folder).keyEpoch, base64urlDecode(envelope).size to epoch)
    }

    /* The same, and this phone has read its new keys for something else while the change's work was on its way. Fails if the change goes on with those it began with. */
    @Test
    fun aKeyChangeThatMeetsNewKeysOfThisAccountBeginsAgainWithThem() {
        known()
        upgradesMeanwhile { maya("second") }
        server.beforeShare = null
        val folder = server.folder(server.root, "Trip")
        val made = vault.share(vault.list(server.root, server.workspace).rows.single { it.id == folder }, vault.checkGrantee(stored()!!), "viewer").share.id
        server.rotationShares[folder] = mutableListOf(JSONObject().put("id", made).put("granteeUserId", maya).put("grantee", maya("second").served.toJson()))
        server.beforeAnswer = { _, path -> if (path.contains("/rotation/work") && server.me.keys.identityVersion == 2u) { server.upgradeMyKeys(); vault.servedIdentityKeys() } }
        vault.rotate(vault.resolve(folder))
        assertEquals(5883, base64urlDecode(server.sharesNow.getValue(made).first).size)
    }

    /* This account's keys were replaced on another device. What the old ones signed isn't vouched for again by the new. Fails if a key change reads it as this account's own. */
    @Test
    fun aKeyChangeAfterKeysWereReplacedElsewhereVouchesForNothingTheOldOnesSigned() {
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        vault.trust()
        server.replaceMyKeys()
        vault.rotate(item)
        val fresh = Vault(RuntimeEnvironment.getApplication(), DriveApi(Shared.session(RuntimeEnvironment.getApplication())!!))
        assertEquals(com.hushos.core.Integrity.RESEALED, metadataVerdict(fresh.resolve(folder).node, fresh.trust()))
    }

    /* Shared to the keys this account got on another device. Fails if it stays shut until the app starts again, or a share that never opens asks each time. */
    @Test
    fun whatIsSharedToKeysThisAccountGotElsewhereOpens() {
        known()
        vault.identityKeys()
        server.upgradeMyKeys()
        shares(by = "second", now = maya("second"), bytes = 5045)
        assertTrue(opens())
        fun asked() = synchronized(server.requests) { server.requests.count { it.endsWith("/auth/identity") } }
        shares(by = "third", now = maya("second"), bytes = 6363, more = true)
        val listed = server.extraRoutes!!
        // Signed out meanwhile: said as that, not as shares that don't open.
        server.extraRoutes = { method, segments, query, body -> if (segments == listOf("auth", "identity")) 401 to JSONObject() else listed(method, segments, query, body) }
        assertThrows(com.hushos.app.data.drive.NotAuthenticated::class.java) { vault.mountShares() }
        // No answer for now: asked once a listing, however many are shut, and again with the next.
        val early = asked()
        server.extraRoutes = { method, segments, query, body -> if (segments == listOf("auth", "identity")) 503 to JSONObject() else listed(method, segments, query, body) }
        repeat(2) { assertTrue(vault.mountShares().none { it.root != null }) }
        assertEquals(early + 2, asked())
        server.extraRoutes = listed
        // The connection gone at that question: only what doesn't open is said to be shut, and the listing stands.
        server.dropReply = { _, path -> path == "auth/identity" }
        assertEquals(2, vault.mountShares().count { it.root == null })
        server.dropReply = null
        val before = asked()
        repeat(3) { assertTrue(vault.mountShares().none { it.root != null }) }
        assertEquals(before + 1, asked())
        // The app locked at that question: the listing ends as that.
        shares(by = "third", now = maya("second"), bytes = 6363, more = true)
        server.beforeAnswer = { _, path -> if (path == "auth/identity") com.hushos.app.data.families.FamilySessions.lock() }
        assertThrows(com.hushos.app.data.vault.SessionEnded::class.java) { vault.mountShares() }
    }

    /*
     * The app is locked as a key change begins, while it asks for this account's keys or for those from before: it ends as that,
     * and nothing was sent. Fails if it is said as not knowing whom to trust, or goes on.
     */
    @Test
    fun aKeyChangeTheAppIsLockedUnderEndsAsThat() {
        known()
        vault.identityKeys()
        server.upgradeMyKeys()
        val folder = server.folder(server.root, "Trip")
        for (asked in listOf("auth/identity", "auth/identity/history")) {
            val open = Vault(RuntimeEnvironment.getApplication(), DriveApi(Shared.session(RuntimeEnvironment.getApplication())!!))
            val item = open.list(server.root, server.workspace).rows.single { it.id == folder }
            server.beforeAnswer = { _, path -> if (path == asked) com.hushos.app.data.families.FamilySessions.lock() }
            val ended = assertThrows(asked, Exception::class.java) { open.rotate(item) }
            assertTrue("$asked: $ended", ended is com.hushos.app.data.vault.SessionEnded)
            server.beforeAnswer = null
        }
        assertEquals(0, server.rotationBatches.size)
    }

    /* Others share the item at the same moment, and then her keys are what moved. Fails if the look at her keys starts the item's tries over. */
    @Test
    fun aLookAtTheirKeysIsOneOfTheItemsTriesAndNotANewStart() {
        known()
        var now = maya("second")
        val sent = upgradesMeanwhile { now }
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        val checked = vault.checkGrantee(stored()!!)
        now = maya("third", upgrade = "upgrade")
        // Which of the requests somebody else's share lands ahead of, and what each then carries.
        for ((others, carried) in listOf(setOf(1, 2, 3) to List(4) { 4565 }, setOf(1, 2, 4, 5) to listOf(4565, 4565, 4565, 5045), setOf(1, 2) to listOf(4565, 4565, 4565, 5045))) {
            sent.clear()
            var request = 0
            server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/shares") && ++request in others) server.touch(folder) }
            val refused = runCatching { vault.share(item, checked, "viewer") }.exceptionOrNull()
            assertEquals("$others", if (others.size == 2) null else "stale", (refused as ApiError?)?.code)
            assertEquals("$others", carried, sent)
        }
    }

    /*
     * A copy made for the share, which the server refused; the look at her keys that follows gets no answer. Nothing was sent
     * after the refusal, so nobody was given the copy: it goes. Fails if it is kept as one that may have been shared.
     */
    @Test
    fun aRefusedShareStaysRefusedWhenHerKeysCantBeLookedUpAfterIt() {
        known()
        var now: Contact? = maya("second")
        val sent = upgradesMeanwhile { now }
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        val checked = vault.checkGrantee(stored()!!)
        now = null
        val gone = ArrayList<String>()
        val copy = ImageClean.Cleaned(item, "version") { gone.add(folder); CopyRemoval.REMOVED }
        assertThrows(ImageClean.NotShared::class.java) { ImageClean.grant(copy, { true }) { onSend -> vault.share(item, checked, "viewer", onSend = onSend) } }
        assertEquals(listOf(4565) to listOf(folder), sent to gone)
    }

    /* A copy's share refused, and she is looked up for another try, the sheet closing meanwhile or not: what was sent, whether the copy went, and what is said. */
    private fun triedAgain(closes: Boolean): Triple<List<Int>, Boolean, Throwable?> {
        known()
        var now = maya("second")
        var refusedOnce = false
        val sent = upgradesMeanwhile { now }
        val refuses = server.beforeShare!!
        // Her new form is taken by nobody: no definite answer.
        server.beforeShare = { body -> (refuses(body) ?: (503 to JSONObject().put("message", "down"))).also { refusedOnce = true } }
        val folder = server.folder(server.root, "Trip")
        val item = vault.list(server.root, server.workspace).rows.single { it.id == folder }
        val checked = vault.checkGrantee(stored()!!)
        now = maya("third", upgrade = "upgrade")
        var open = true
        server.beforeAnswer = { _, path -> if (closes && refusedOnce && path.endsWith("contacts/lookup")) open = false }
        var gone = false
        val copy = ImageClean.Cleaned(item, "version") { gone = true; CopyRemoval.REMOVED }
        val said = runCatching { ImageClean.grant(copy, { open }) { onSend -> vault.share(item, checked, "viewer", onSend = onSend) } }.exceptionOrNull()
        return Triple(sent.toList(), gone, said)
    }

    /* The second request never went out, so nobody was given the copy: it goes. Fails if the first one, long refused, still counts as one that may have been taken. */
    @Test
    fun aSheetClosedBeforeTheNextTryWentOutTakesTheCopyAway() {
        val (sent, gone, said) = triedAgain(closes = true)
        assertEquals(listOf(4565) to true, sent to gone)
        assertTrue("$said", said is ImageClean.NotShared && said.stopped)
    }

    /* Fails if the first request's refusal answers for the second, which may have been taken. */
    @Test
    fun aNextTryWithNoDefiniteAnswerKeepsTheCopyAndSaysSo() {
        val (sent, gone, said) = triedAgain(closes = false)
        assertEquals(listOf(4565, 5045) to false, sent to gone)
        assertEquals("“Trip” may have been shared, so it was kept. Check who can open it.", said?.message)
    }
}
