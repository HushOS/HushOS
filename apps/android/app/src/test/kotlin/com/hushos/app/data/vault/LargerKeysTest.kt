package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.newerKeys
import com.hushos.app.data.trust.ShareSeals
import com.hushos.core.deviceRemember
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import java.io.File
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * This account moved to version 3 keys by the app in front (Vault.moveToLargerKeys), over its real requests: once an unlock, beside
 * everything else. What becomes of each answer is OwnIdentityTest's.
 */
@RunWith(RobolectricTestRunner::class)
class LargerKeysTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private val asked = CopyOnWriteArrayList<String>()
    private val sent = CopyOnWriteArrayList<JSONObject>()
    private var takes = true
    private val wait = Auth.largerKeysWait

    /* The version of the key this phone's record holds: the workspace's grant, at 1, doesn't tell it. */
    private val accountKeyVersion = 4uL

    @Before
    fun signIn() {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("larger-keys-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, accountKeyVersion, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        server.extraRoutes = { method, segments, _, body ->
            when {
                method == "GET" && segments.last() == "capabilities" -> 200 to JSONObject().put("identityV3", takes)
                method == "POST" && segments.takeLast(2) == listOf("upgrade", "v3") -> {
                    sent += body
                    // The very keys sent: every device makes the same.
                    200 to JSONObject().put("identity", Auth.json(server.upgradeMyKeys().envelope))
                }
                else -> null
            }
        }
        server.beforeAnswer = { _, path -> asked += path }
    }

    @After
    fun close() { Auth.largerKeysWait = wait; server.close() }

    private fun capabilities() = asked.count { it.endsWith("capabilities") }

    @Test
    fun theAccountIsMovedOnceWithTheKeysBeforeBesideIt() {
        val before = vault.identityKeys()
        ShareSeals.of(context).lastPass = 7L
        assertTrue(vault.moveToLargerKeys())
        val now = vault.identityKeys()
        assertEquals(3u to before.keyVersion + 1uL, now.identityVersion to now.keyVersion)
        val body = sent.single()
        assertEquals(now.mlDsaPublicKey, body.getJSONObject("identity").getJSONObject("mlDsa").getString("publicKey"))
        assertEquals(accountKeyVersion.toLong(), body.getLong("accountKeyVersion"))
        // What was shared waits to be sealed by them, and nobody has to ask for the keys before.
        val seals = ShareSeals.of(context)
        assertEquals(0L, seals.lastPass)
        // A pass that began with the keys before, and ends now, doesn't stand for these.
        seals.passed(before.keyVersion, System.currentTimeMillis())
        assertTrue(vault.resealDue())
        seals.passed(now.keyVersion, System.currentTimeMillis())
        assertFalse(vault.resealDue())
        asked.clear()
        assertEquals(listOf(now.keyVersion, before.keyVersion), vault.identities(strict = true).map { it.keyVersion })
        assertEquals(emptyList<String>(), asked)
        assertFalse(vault.moveToLargerKeys())
        assertEquals(1, sent.size)
    }

    @Test
    fun itIsTriedOnceAnUnlock() {
        takes = false
        repeat(2) { assertFalse(vault.moveToLargerKeys()) }
        assertEquals(1, capabilities())
        takes = true
        assertFalse(vault.moveToLargerKeys())
        assertTrue(Vault(context, DriveApi(Shared.session(context)!!)).moveToLargerKeys())
        assertEquals(2, capabilities())
    }

    /* The keys before can't be read for now: they are left for whoever asks next. An ended session is said, as anywhere else. */
    private fun withTheHistoryAnswering(status: Int) {
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (segments.last() == "history") status to JSONObject().put("message", "No.") else routes(method, segments, query, body)
        }
    }

    @Test
    fun theKeysBeforeMayComeLater() {
        withTheHistoryAnswering(500)
        assertTrue(vault.moveToLargerKeys())
        assertEquals(3u, vault.identityKeys().identityVersion)
    }

    @Test
    fun anEndedSessionIsNotPassedOver() {
        withTheHistoryAnswering(401)
        assertThrows(com.hushos.app.data.drive.NotAuthenticated::class.java) { vault.moveToLargerKeys() }
    }

    /* Another of this phone's vaults opened newer keys while the history came: these don't take their place. */
    @Test
    fun keysOlderThanSeenMeanwhileAreNotTaken() {
        vault.identityKeys()
        server.beforeAnswer = { _, path -> if (path.endsWith("identity/history")) vault.marks().recordIdentity(server.userId, 9uL, 3u) }
        assertThrows(com.hushos.app.data.account.IdentityRolledBack::class.java) { vault.moveToLargerKeys() }
        assertEquals(null, vault.fingerprintInUse())
    }

    /* This phone couldn't note down that it has seen the larger keys: those before aren't used on, and the next to ask opens what is served. */
    @Test
    fun keysBeforeOnesThatCouldNotBeNotedAreNotUsedOn() {
        vault.identityKeys()
        val marks = File(context.noBackupFilesDir, com.hushos.app.data.account.SettingsMark.FOLDER)
        try {
            assertTrue(marks.setWritable(false))
            assertThrows(com.hushos.app.data.account.MarksUnsaved::class.java) { vault.moveToLargerKeys() }
        } finally {
            marks.setWritable(true)
        }
        assertEquals(null, vault.fingerprintInUse())
        assertEquals(3u, vault.identityKeys().identityVersion)
    }

    /* Opening the keys alone, as the Files app and the jobs do, moves nothing. */
    @Test
    fun whoOnlyOpensTheKeysNeverAsks() {
        vault.identityKeys()
        vault.trust()
        assertEquals(0 to 0, capabilities() to sent.size)
    }

    /*
     * No answer to one of its requests, and meanwhile the keys in use are handed out and sign. Fails if anything waits for it.
     * `after` has the move, still under way, and lets the answer come.
     */
    private fun whileUnanswered(path: String, after: (CompletableFuture<Boolean>, () -> Unit) -> Unit) {
        assertEquals(2u, vault.identityKeys().identityVersion)
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)
        server.beforeAnswer = { _, asked -> if (asked.endsWith(path) && arrived.count > 0) { arrived.countDown(); release.await(30, TimeUnit.SECONDS) } }
        try {
            val moving = CompletableFuture.supplyAsync { vault.moveToLargerKeys() }
            assertTrue(arrived.await(10, TimeUnit.SECONDS))
            val meanwhile = CompletableFuture.supplyAsync { vault.identityKeys().identityVersion to vault.createFolder(vault.rootId, "Trip").name }
            assertEquals(2u to "Trip", meanwhile.get(10, TimeUnit.SECONDS))
            assertFalse(moving.isDone)
            after(moving) { release.countDown() }
        } finally {
            release.countDown()
        }
    }

    /* And signed out or locked while it was asked, nothing is sent. */
    @Test
    fun nothingWaitsWhileItAsks() = whileUnanswered("capabilities") { moving, answer ->
        vault.close()
        answer()
        assertThrows(java.util.concurrent.ExecutionException::class.java) { moving.get(20, TimeUnit.SECONDS) }
        assertEquals(0, sent.size)
    }

    @Test
    fun nothingWaitsWhileItSends() = whileUnanswered("upgrade/v3") { moving, answer ->
        answer()
        assertTrue(moving.get(20, TimeUnit.SECONDS))
        assertEquals(3u, vault.identityKeys().identityVersion)
    }

    @Test
    fun nothingWaitsWhileItReadsWhatWasStored() = whileUnanswered("auth/identity") { moving, answer ->
        answer()
        assertTrue(moving.get(20, TimeUnit.SECONDS))
        assertEquals(3u, vault.identityKeys().identityVersion)
    }

    /* The server takes its time to say whether it takes them: no answer is no. */
    @Test
    fun noAnswerInTimeIsNo() {
        Auth.largerKeysWait = 200
        val release = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("capabilities")) release.await(30, TimeUnit.SECONDS) }
        assertFalse(vault.moveToLargerKeys())
        release.countDown()
        assertEquals(0, sent.size)
    }

    /* Another device moved the account, and the server says so as it refuses an upload in the old form. Fails if the next write goes by the old keys too. */
    @Test
    fun aRefusalThatNamesNewerKeysHasThemOpened() {
        val cases = JSONObject(File("../../../crates/hushos-core/fixtures/own-identity-cases.json").readText()).getJSONArray("writes")
        for (row in (0 until cases.length()).map(cases::getJSONObject))
            assertEquals(row.toString(), row.getBoolean("newerKeys"), newerKeys(row.getJSONObject("body")))
        assertEquals(2u, vault.identityKeys().identityVersion)
        server.upgradeMyKeys()
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.last() == "folders")
                409 to JSONObject().put("code", "unsupported").put("message", "Update HushOS to upload.").put("data", JSONObject().put("identity", "upgraded"))
            else routes(method, segments, query, body)
        }
        assertThrows(ApiError::class.java) { vault.createFolder(vault.rootId, "Trip") }
        assertEquals(3u, vault.identityKeys().identityVersion)
    }

    /* New keys in place of the ones in use say under which account key they are sealed, and bring their consent where the keys before are version 2. */
    @Test
    fun replacedKeysNameTheAccountKeyAndBringTheirConsent() {
        for (version in listOf(2, 3)) {
            val sent = ArrayList<JSONObject>()
            val routes = server.extraRoutes!!
            server.extraRoutes = { method, segments, query, body ->
                if (method == "POST" && segments.last() == "succession") { sent += body; 409 to JSONObject().put("message", "Your keys changed.") }
                else routes(method, segments, query, body)
            }
            runCatching { vault.replaceSharingKeys() }
            server.extraRoutes = routes
            assertEquals(accountKeyVersion.toLong(), sent.single().getLong("accountKeyVersion"))
            assertEquals(version == 2, sent.single().has("consent"))
            if (version == 2) { server.upgradeMyKeys(); vault.servedIdentityKeys() }
        }
    }
}
