package com.hushos.app.data.account

import com.hushos.app.data.drive.Shared
import com.hushos.core.IdentityKeys
import com.hushos.core.LoginFinish
import com.hushos.core.DeviceMemory
import com.hushos.core.accountCreate
import com.hushos.core.accountSeal
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.deviceRestore
import com.hushos.core.identityCreate
import com.hushos.core.identityUpgradeV3
import com.hushos.core.opaqueStartRegistration
import com.hushos.core.ownIdentityOpen
import com.hushos.core.randomBytes
import com.hushos.core.recoveryCreate
import java.text.Normalizer
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

/*
 * A password over 128 characters on an account the web made when its boxes cut it there, or that took the whole: the
 * iPhone's TypedPasswordTests, case for case. What the core makes of either is crates/hushos-core's test; here it is
 * what the phone sends, and after what.
 */
class TypedPasswordTest {
    private val long = "long enough to be cut ".repeat(7) + "🙂"
    private val held = long.take(128)
    private val me = UUID.randomUUID().toString()
    private val real = TypedPassword.finishLogin
    private val start = "/api/auth/delete/start"
    private val finish = "/api/auth/delete/finish"

    @After
    fun backToTheCore() { TypedPassword.finishLogin = real }

    private fun session(server: ScriptedServer) = Shared.Session(server.origin, UUID.randomUUID().toString(), me)

    /* Stands in for the core's own check, which needs a real server's reply: this is the account's password, and no other. */
    private fun opening(password: String, key: ByteArray = ByteArray(64) { 7 }) {
        TypedPassword.finishLogin = { tried, _, response ->
            if (Normalizer.normalize(tried, Normalizer.Form.NFC) != password) null else LoginFinish("finish of $response", ByteArray(0), key, "")
        }
    }

    /* Each start has its own attempt, and a confirmation is taken only with the one its finish belongs to. */
    private fun server(limitedAt: Int? = null) = ScriptedServer { path, body, nth ->
        when {
            path == start && nth == limitedAt -> ScriptedServer.refused(429, "Too many attempts. Please try again in 15 minutes.")
            path == start -> ScriptedServer.ok(JSONObject().put("attemptToken", "attempt $nth").put("loginResponse", "$nth"))
            body.optString("finishLoginRequest") == "finish of ${body.optString("attemptToken").removePrefix("attempt ")}" -> ScriptedServer.ok()
            else -> ScriptedServer.refused(401, "No.")
        }
    }

    @Test
    fun theWholeOfItIsTriedFirstAndTheCutOneSecond() {
        for ((password, tries) in listOf(long to 1, held to 2)) server().use { server ->
            opening(password)
            Auth.deleteAccountAt(session(server), long, null)
            assertEquals(tries to 1, server.sent(start).size to server.sent(finish).size)
        }
    }

    @Test
    fun aWrongOneIsTriedAgainOnlyWhenTheWebWouldHaveCutIt() {
        opening(held)
        for ((typed, tries) in listOf("not the password" to 1, "w".repeat(128) to 1, "w".repeat(129) to 2)) server().use { server ->
            val refused = assertThrows(AuthFailure::class.java) { Auth.deleteAccountAt(session(server), typed, null) }
            assertEquals("The password is not right.", refused.message)
            assertEquals(tries to 0, server.sent(start).size to server.sent(finish).size)
        }
    }

    @Test
    fun aLimitSaysNothingOfThePasswordAndIsNotTriedAgain() {
        opening(held)
        for (limited in listOf(1, 2)) server(limited).use { server ->
            val refused = assertThrows(AuthFailure::class.java) { Auth.deleteAccountAt(session(server), long, null) }
            assertEquals("Too many attempts. Please try again in 15 minutes.", refused.message)
            assertEquals(limited, server.sent(start).size)
        }
    }

    /* The server counts a start that is never finished as a guess, and warns the owner at the sixth. */
    @Test
    fun confirmedAgainItTakesOneTryWhileThisSessionLasts() = server().use { server ->
        opening(held)
        fun tries(session: Shared.Session, typed: String = long): Int {
            val before = server.sent(start).size
            runCatching { Auth.deleteAccountAt(session, typed, null) }
            return server.sent(start).size - before
        }
        val first = session(server)
        assertEquals(2, tries(first))
        assertEquals(1, tries(first))
        // A wrong one is still tried both ways: what is remembered only says which goes first.
        assertEquals(2, tries(first, "w".repeat(200)))
        // Signed out and in again, or another account: nothing is known.
        assertEquals(2, tries(session(server)))
    }

    /*
     * A method removed under words that say the step stays on, when the others went elsewhere meanwhile: the server
     * is told what was said, its refusal is told apart, and only the press after it turns the step off.
     */
    @Test
    fun removingTheOnlyMethodLeftIsRefusedUntilThePersonWasToldWhatItDoes() {
        val said = "This is your only method now, so removing it turns two-step sign-in off."
        opening(held)
        ScriptedServer { path, body, nth ->
            when {
                path == "/api/auth/two-step/reauth" -> ScriptedServer.ok(JSONObject().put("attemptToken", "attempt $nth").put("loginResponse", "$nth"))
                body.opt("stepStays") == true -> ScriptedServer.refused(409, said, "last-method")
                else -> ScriptedServer.ok(JSONObject().put("removed", true).put("on", false))
            }
        }.use { server ->
            val refused = assertThrows(StepRefused::class.java) { TwoStep.removeMethod(session(server), "m", held, null, stepStays = true) }
            assertEquals(com.hushos.core.StepRefusal.LAST_METHOD to said, refused.refusal to refused.message)
            assertEquals(false, TwoStep.removeMethod(session(server), "m", held, null, stepStays = false))
        }
    }

    /*
     * Before App lock goes on: what a sign-in brings has to open to the account key this phone holds. Fails if a lock is turned on
     * over the last copy of a key the password doesn't bring back, or on a server's bare yes.
     */
    @Test
    fun appLockNeedsAPasswordThatBringsThisPhonesKey() {
        val export = randomBytes(64u)
        val key = randomBytes(32u)
        opening(held, export)
        val pair = deviceRemember(me, key, 1uL, 1uL, UUID.randomUUID().toString())
        fun proves(answer: JSONObject, held: DeviceMemory? = pair) = ScriptedServer { path, _, nth ->
            if (path == "/api/auth/two-step/reauth") ScriptedServer.ok(JSONObject().put("attemptToken", "attempt $nth").put("loginResponse", "$nth"))
            else ScriptedServer.ok(answer)
        }.use { server -> runCatching { TwoStep.proveSignIn(session(server), this.held, null, held) }.exceptionOrNull() }
        fun answer(export: ByteArray, key: ByteArray) = accountSeal(me, export, key, 1uL, 1uL).let {
            JSONObject().put("envelope", JSONObject().put("envelopeVersion", it.envelopeVersion.toInt()).put("keyVersion", 1).put("credentialVersion", 1)
                .put("wrappingSalt", it.wrappingSalt).put("wrappingNonce", it.wrappingNonce).put("encryptedKey", it.encryptedKey))
        }
        assertEquals(null, proves(answer(export, key)))
        assertEquals("another key", TwoStep.NOT_THE_KEY, proves(answer(export, randomBytes(32u)))?.message)
        assertEquals("one the password doesn't open", TwoStep.NOT_THE_KEY, proves(answer(randomBytes(64u), key))?.message)
        assertEquals("nothing to seal", TwoStep.NOT_THE_KEY, proves(answer(export, key), null)?.message)
        assertEquals(LostReply::class.java, proves(JSONObject().put("success", true))?.javaClass)
    }

    /* The account of `held`, as `security/start` hands it over; `judge` sees what the server was sent. */
    private fun change(to: String, judge: (ScriptedServer, Throwable?) -> Unit) {
        val key = randomBytes(64u)
        // The server's half of a registration, two points; any that aren't the phone's own will do.
        val point = base64urlDecode(opaqueStartRegistration("another").request)
        val account = accountCreate(me, key, false).envelope
        opening(held, key)
        ScriptedServer { path, body, nth ->
            if (path != "/api/auth/security/start") return@ScriptedServer ScriptedServer.ok()
            ScriptedServer.ok(JSONObject().put("userId", me).put("attemptToken", "attempt $nth").put("loginResponse", "$nth")
                .put("registrationResponse", base64urlEncode(point + point))
                .put("envelope", JSONObject().put("envelopeVersion", account.envelopeVersion.toInt()).put("keyVersion", account.keyVersion.toLong())
                    .put("credentialVersion", account.credentialVersion.toLong()).put("wrappingSalt", account.wrappingSalt)
                    .put("wrappingNonce", account.wrappingNonce).put("encryptedKey", account.encryptedKey)))
        }.use { server -> judge(server, runCatching { Auth.changePasswordAt(session(server), long, to, null) }.exceptionOrNull()) }
    }

    @Test
    fun aNewPasswordIsSetWithTheTryThatOpenedTheAccount() = change("a new password for this") { server, error ->
        error?.let { throw it }
        // Sealed again from the envelope the second try's key opened: with the first's it would not have got here.
        assertEquals(2, server.sent("/api/auth/security/start").size)
        val sent = server.sent("/api/auth/security/finish").single()
        assertEquals("attempt 2" to "finish of 2", sent.getString("attemptToken") to sent.getString("finishLoginRequest"))
        assertEquals(2, sent.getJSONObject("envelope").getInt("credentialVersion"))
    }

    @Test
    fun itsOwnCutFormIsNoNewPasswordAndNothingIsSent() = change(held) { server, error ->
        assertEquals("Choose a password you haven’t used here.", error?.message)
        assertEquals(0, server.sent("/api/auth/security/finish").size)
    }

    /*
     * A new account key under an account on version 3 keys, with every kind it had before in its history. Fails if one of them
     * is left out or doesn't open under the new key as it did: the account, or what was shared with it, would be lost with the old one.
     */
    @Test
    fun aNewAccountKeyTakesEveryKindOfIdentityAlong() {
        val export = randomBytes(64u)
        val root = randomBytes(32u)
        val second = identityCreate(me, root, 2uL)
        val first = identityCreate(me, root, 1uL).copy(version = 1u, mlDsa = null, keysSignature = null).let { it.copy(kem = it.kem!!.copy(signature = null)) }
        val third = identityUpgradeV3(me, root, second).identity
        val held = listOf(first, second, third)
        val account = accountSeal(me, export, root, 1uL, 1uL)
        val recovery = recoveryCreate(me, root, 1uL, 1uL).envelope
        val point = base64urlDecode(opaqueStartRegistration("another").request)
        opening(this.held, export)
        ScriptedServer { path, _, nth ->
            if (path != "/api/auth/security/start") return@ScriptedServer ScriptedServer.ok()
            ScriptedServer.ok(JSONObject().put("userId", me).put("attemptToken", "attempt $nth").put("loginResponse", "$nth")
                .put("registrationResponse", base64urlEncode(point + point)).put("recovery", Auth.json(recovery)).put("workspaces", JSONArray())
                .put("identity", Auth.json(third)).put("identityHistory", JSONArray(listOf(first, second).map(Auth::json)))
                .put("envelope", JSONObject().put("envelopeVersion", account.envelopeVersion.toInt()).put("keyVersion", 1).put("credentialVersion", 1)
                    .put("wrappingSalt", account.wrappingSalt).put("wrappingNonce", account.wrappingNonce).put("encryptedKey", account.encryptedKey)))
        }.use { server ->
            val made = Auth.rotateKeysAt(session(server), this.held, null)
            val body = server.sent("/api/auth/security/finish").single()
            val memory = made.memory!!
            val next = deviceRestore(memory.bundle, memory.deviceKey)
            assertFalse(root.contentEquals(next))
            val history = body.getJSONArray("identityHistory")
            val sent = (0 until history.length()).map(history::getJSONObject) + body.getJSONObject("identity")
            // Every half, private ones too, as text: two arrays are never equal.
            fun halves(of: IdentityKeys) = listOf(of.identityVersion, of.keyVersion, of.encryptionPublicKey, of.signingPublicKey, of.mlDsaPublicKey, of.kemPublicKey,
                of.encryptionPrivateKey.contentToString(), of.signingSeed.contentToString(), of.mlDsaSeed.contentToString(), of.kemSeed.contentToString())
            assertEquals(held.map { halves(ownIdentityOpen(me, root, it)) }, sent.map { halves(ownIdentityOpen(me, next, Auth.identityEnvelope(it))) })
        }
    }
}
