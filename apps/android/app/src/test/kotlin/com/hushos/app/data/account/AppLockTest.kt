package com.hushos.app.data.account

import android.content.SharedPreferences
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.sync
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.core.accountSeal
import com.hushos.core.deviceRemember
import com.hushos.core.deviceRestore
import com.hushos.core.randomBytes
import org.junit.After
import org.junit.Assert.assertArrayEquals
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
import java.lang.ref.WeakReference
import java.util.UUID

/*
 * The app lock's rules: no step of turning it on or off can cost the sign-in, a locked HushOS holds nothing that opens the drive,
 * and it locks when it says. AppLockTests.swift asks the same of the iPhone.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AppLockTest {
    private companion object {
        val ONE = LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val TWO = LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000002", "Hx4dHBsaGRgXFhUUExIREA8ODQwLCgkIBwYFBAMCAQA")
    }

    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val key = randomBytes(32u)
    private var now = 1_000_000L
    private val goesOn = AppLock.goOn
    private val aside = AppLock.aside

    private fun store() = Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }

    @Before
    fun signIn() {
        freshMirror()
        FamilyFixture.signIn(server, "app-lock-test")
        AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        AppLock.clock = { now }
        AppLock.goOn = {}
        AppLock.aside = { it() }
        // On screen, signed in: no absence of the test before goes on.
        AppLock.entered(app)
    }

    @After
    fun close() {
        AppLock.forget()
        AppLock.entered(app)
        AppLock.clock = android.os.SystemClock::elapsedRealtime
        AppLock.goOn = goesOn
        AppLock.aside = aside
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun vault() = Vault.fromShared(app)!!
    private fun accountKey(): ByteArray = Shared.device(app)!!.let { deviceRestore(it.bundle, it.deviceKey) }
    /* The process ended, and with it every key it held. */
    private fun started() {
        AppLock.forget()
        AppLock.entered(app)
        Shared.deviceWritten = false
    }

    /* The disk refuses to write `item`: Android then answers with what was to be written all the same. */
    private class Refusing(private val real: SharedPreferences, private var refusals: Int, private val item: String = "device") : SharedPreferences by real {
        override fun edit(): SharedPreferences.Editor = real.edit().let { edit ->
            object : SharedPreferences.Editor by edit {
                private var pair = false
                override fun putString(key: String?, value: String?) = apply { pair = pair || key == item; edit.putString(key, value) }
                override fun remove(key: String?) = apply { edit.remove(key) }
                override fun commit() = edit.commit() && !(pair && refusals-- > 0)
            }
        }
    }

    /* Each write of the pair refused once. Fails if the change is taken for made, or if what is read then is not what was there before. */
    @Test
    fun aRefusedWriteLeavesTheLockAsItWas() {
        val real = store().get(null) as SharedPreferences
        fun <T> refused(change: () -> T): T = try { store().set(null, Refusing(real, 1)); change() } finally { store().set(null, real) }

        assertFalse(refused { AppLock.turnOn(app, Shared.session(app)!!, ONE, key) })
        assertEquals(AppLock.State.OFF, AppLock.look(app))
        assertArrayEquals(server.accountKey, accountKey())

        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        assertFalse(refused { AppLock.turnOff(app, ONE, key) })
        assertTrue(AppLock.isOn(app))
        assertArrayEquals(server.accountKey, accountKey())
        started()
        assertTrue("the key it is under still opens it", AppLock.unlock(app, ONE, key))
        assertArrayEquals(server.accountKey, accountKey())
    }

    /*
     * On, and the process ended: only the lock key opens the account. Fails if the pair, or the key inside it, is still stored as it
     * was, if another key or another lock's opens it, or if a refusal costs the session or the item.
     */
    @Test
    fun onlyTheLockKeyOpensIt() {
        val pair = Shared.device(app)!!
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val stored = (store().get(null) as SharedPreferences).all.values.joinToString()
        assertFalse("the key of the pair is stored", com.hushos.core.base64urlEncode(pair.deviceKey) in stored)
        assertFalse("the lock key is stored", com.hushos.core.base64urlEncode(key) in stored)
        started()

        assertEquals(AppLock.State.LOCKED, AppLock.look(app))
        assertThrows(AppLocked::class.java) { Shared.device(app) }
        assertThrows(AppLocked::class.java) { Vault.fromShared(app) }
        assertFalse(AppLock.unlock(app, ONE, randomBytes(32u)))
        assertFalse(AppLock.unlock(app, TWO, key))
        assertThrows(AppLocked::class.java) { Shared.device(app) }
        assertNotNull(Shared.session(app))

        assertTrue(AppLock.unlock(app, ONE, key))
        assertArrayEquals(server.accountKey, accountKey())
        assertTrue(vault().buildCatalogue())
        assertTrue(AppLock.turnOff(app, ONE, key))
        started()
        assertEquals(AppLock.State.OFF, AppLock.look(app))
        assertArrayEquals(server.accountKey, accountKey())
    }

    /*
     * A new pair stored while the lock is on. Fails if a new password or account key puts the pair back in clear, or if a sign-in
     * made because the check couldn't be leaves the phone locked under a key that is gone.
     */
    @Test
    fun aNewPairStaysSealedAndASignInTurnsTheLockOff() {
        val next = randomBytes(32u)
        fun pair(key: ByteArray) = deviceRemember(server.userId, key, 1uL, 2uL, UUID.randomUUID().toString())
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        Shared.writeDevice(app, pair(next))
        assertNull(Shared.openDevice(app))
        assertArrayEquals(next, accountKey())
        started()
        assertTrue(AppLock.unlock(app, ONE, key))
        assertArrayEquals(next, accountKey())

        AppLock.lock(app)
        org.junit.Assert.assertThrows("an answer that comes after the lock turns nothing off", AppLocked::class.java) { Shared.writeDevice(app, pair(server.accountKey)) }
        assertTrue(AppLock.isOn(app))
        Shared.writeDevice(app, pair(server.accountKey), signsIn = true)
        assertEquals(AppLock.State.OFF, AppLock.look(app))
        assertArrayEquals(server.accountKey, accountKey())

        // The same while the key is still held for what couldn't be put away; and the next lock isn't covered from its start.
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, TWO, key))
        val done = AppLock.keepsWork { false }
        AppLock.lock(app)
        assertEquals(AppLock.State.COVERED, AppLock.look(app))
        Shared.writeDevice(app, pair(server.accountKey), signsIn = true)
        done()
        assertEquals(AppLock.State.OFF, AppLock.look(app))
        assertArrayEquals(server.accountKey, accountKey())
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        assertEquals(AppLock.State.OPEN, AppLock.look(app))
        // Signed in again with HushOS open: the lock stays on.
        Shared.writeDevice(app, pair(next), signsIn = true)
        assertEquals(AppLock.State.OPEN, AppLock.look(app))
        assertArrayEquals(next, accountKey())
    }

    /*
     * The phone holds a pair that doesn't open, and the person signs in again. Fails if that pair is kept, which would refuse every
     * sign-in after it, or if a good one is thrown away.
     */
    @Test
    fun aSignInReplacesAPairThatDoesNotOpen() {
        val exportKey = randomBytes(64u)
        val sealed = accountSeal(server.userId, exportKey, server.accountKey, 1uL, 1uL)
        val answer = Auth.RawReply(200, "", org.json.JSONObject()
            .put("user", org.json.JSONObject().put("id", server.userId).put("email", "me@example.org").put("name", "Maya"))
            .put("envelope", org.json.JSONObject().put("envelopeVersion", sealed.envelopeVersion.toInt()).put("keyVersion", 1).put("credentialVersion", 1)
                .put("wrappingSalt", sealed.wrappingSalt).put("wrappingNonce", sealed.wrappingNonce).put("encryptedKey", sealed.encryptedKey)), server.token, null)
        fun signIn() = Auth.openSession(app, server.origin, "me@example.org", exportKey, answer, SignInBy.Person)

        val good = Shared.device(app)!!
        signIn()
        assertArrayEquals(good.deviceKey, Shared.device(app)!!.deviceKey)
        Shared.writeDevice(app, com.hushos.core.DeviceMemory(randomBytes(32u), good.bundle))
        signIn()
        assertArrayEquals(server.accountKey, accountKey())

        // Its key wrapped under another password's: nothing of it is stored, or the next start would open its session.
        val stored = Shared.session(app)
        answer.body.getJSONObject("envelope").put("encryptedKey", accountSeal(server.userId, randomBytes(64u), server.accountKey, 1uL, 1uL).encryptedKey)
        assertTrue(runCatching { Auth.openSession(app, server.origin, "me@example.org", exportKey, Auth.RawReply(200, "", answer.body, "a-new-token", null), SignInBy.Person) }.isFailure)
        assertEquals(stored, Shared.session(app))
        answer.body.getJSONObject("envelope").put("encryptedKey", sealed.encryptedKey)

        // Refused by the disk, it isn't a sign-in: there would be a session whose drive never opens.
        Shared.writeDevice(app, com.hushos.core.DeviceMemory(randomBytes(32u), good.bundle))
        val real = store().get(null) as SharedPreferences
        // Nor does it stay at the server, in the person's list of devices.
        val asked = java.util.concurrent.ConcurrentLinkedQueue<String>()
        server.extraRoutes = { _, path, _, _ -> path.last().takeIf { it == "logout" || it == "devices" }?.let { asked += it; 200 to org.json.JSONObject() } }
        answer.body.put("device", org.json.JSONObject().put("id", UUID.randomUUID().toString()).put("registered", false))
        try {
            store().set(null, Refusing(real, 1))
            org.junit.Assert.assertThrows(AuthFailure::class.java) { signIn() }
        } finally { store().set(null, real) }
        assertNull(Shared.session(app))
        assertEquals(listOf("logout"), asked.toList())
        answer.body.remove("device")

        // Nor over another account's lock: what is behind that one never opens for this session.
        signIn()
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        AppLock.lock(app)
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        File(app.filesDir, "account-owner").writeText("99999999-2222-4333-8444-555555555555")
        try {
            store().set(null, Refusing(real, 1))
            org.junit.Assert.assertThrows(AuthFailure::class.java) { signIn() }
        } finally { store().set(null, real) }
        assertNull(Shared.session(app))
        assertEquals(listOf("logout", "logout"), asked.toList())
    }

    /*
     * The app signs in by itself after a change of the account key, and the disk refuses the new pair, with the lock on and without it.
     * Fails if the new session is stored beside the old pair, which never opens the account again, or if the pair can't be stored a
     * moment later.
     */
    @Test
    fun aChangesOwnSignInBringsNoSessionWithoutItsPair() {
        val exportKey = randomBytes(64u)
        for (locks in listOf(false, true)) {
            if (locks) assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
            val next = randomBytes(32u)
            val version = if (locks) 3uL else 2uL
            val before = Shared.session(app)!!
            val had = accountKey()
            val sealed = accountSeal(server.userId, exportKey, next, version, version)
            val answer = Auth.RawReply(200, "", org.json.JSONObject()
                .put("user", org.json.JSONObject().put("id", server.userId).put("email", "me@example.org").put("name", "Maya"))
                .put("envelope", org.json.JSONObject().put("envelopeVersion", sealed.envelopeVersion.toInt()).put("keyVersion", version.toLong()).put("credentialVersion", version.toLong())
                    .put("wrappingSalt", sealed.wrappingSalt).put("wrappingNonce", sealed.wrappingNonce).put("encryptedKey", sealed.encryptedKey)), "after-the-change-$locks", null)
            fun signIn() = Auth.openSession(app, server.origin, "me@example.org", exportKey, answer, SignInBy.change(before))
            val real = store().get(null) as SharedPreferences
            try {
                store().set(null, Refusing(real, 1))
                assertThrows(AuthFailure::class.java) { signIn() }
            } finally { store().set(null, real) }
            assertEquals("the lock $locks", before, Shared.session(app))
            assertArrayEquals(had, accountKey())
            assertEquals(true, Auth.rememberDevice(app, before, deviceRemember(server.userId, next, version, version, UUID.randomUUID().toString())))
            assertArrayEquals(next, accountKey())
            signIn()
            assertEquals("after-the-change-$locks", Shared.session(app)!!.token)
            assertEquals(locks, AppLock.isOn(app))
        }
    }

    /* A phone with no pair. Fails if one the disk refused is read back as stored, or if a pair that only can't be read just now is written over. */
    @Test
    fun aFirstPairTheDiskRefusedIsNotThere() {
        val real = store().get(null) as SharedPreferences
        val pair = Shared.device(app)!!
        val unread = object : SharedPreferences by real { override fun getString(key: String?, default: String?): String? = if (key == "device") throw SecurityException() else real.getString(key, default) }
        try {
            store().set(null, unread)
            assertThrows(AppLocked::class.java) { Shared.writeDevice(app, deviceRemember(server.userId, randomBytes(32u), 1uL, 1uL, UUID.randomUUID().toString())) }
        } finally { store().set(null, real) }
        // The person's own sign-in goes over it, but a disk that refuses leaves what was there.
        try {
            store().set(null, object : SharedPreferences by unread { override fun edit() = throw SecurityException() })
            assertFalse(Shared.writeDevice(app, pair, signsIn = true))
            // As Android does it: what the disk refused stands in this process, and the next write takes it along.
            store().set(null, object : SharedPreferences by unread {
                override fun edit() = real.edit().let { edit -> object : SharedPreferences.Editor by edit {
                    override fun putString(key: String?, value: String?) = apply { edit.putString(key, value) }
                    override fun remove(key: String?) = apply { edit.remove(key) }
                    override fun commit() = edit.commit() && false
                } }
            })
            val other = deviceRemember(server.userId, randomBytes(32u), 1uL, 1uL, UUID.randomUUID().toString())
            assertFalse(Shared.writeDevice(app, other, signsIn = true))
        } finally { store().set(null, real) }
        assertArrayEquals(pair.deviceKey, Shared.device(app)!!.deviceKey)

        real.edit().remove("device").commit()
        try { store().set(null, Refusing(real, 1)); assertFalse(Shared.writeDevice(app, pair, signsIn = true)) } finally { store().set(null, real) }
        assertNull(Shared.device(app))
    }

    /* A stricter choice the disk refused. Fails if it is taken for made: the next start would give the old fifteen minutes. */
    @Test
    fun aRefusedChoiceOfTimeIsSaid() {
        assertTrue(Shared.writeLockAfter(app, LockAfter.FIFTEEN))
        val real = store().get(null) as SharedPreferences
        try { store().set(null, Refusing(real, 1, "lock-after")); assertFalse(Shared.writeLockAfter(app, LockAfter.AT_ONCE)) } finally { store().set(null, real) }
        assertEquals(LockAfter.FIFTEEN, Shared.lockAfter(app))
    }

    private class Keys(vararg ids: String) : LockKeys {
        val left = ids.toMutableSet()
        override fun ofEarlierRuns(): Set<String> = left.toSet()
        override fun delete(id: String) { left -= id }
    }

    /*
     * Which lock keys a start deletes. Fails if the one the item names goes, if any goes by what this process wrote (the disk may have
     * refused it) or by a store that reads as empty, or if one nothing names stays for good.
     */
    @Test
    fun onlyAStartDeletesALockKeyNothingNames() {
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val keys = Keys(ONE.id, TWO.id)
        AppLock.sweep(app, keys)
        assertEquals("by what this process wrote", setOf(ONE.id, TWO.id), keys.left)
        started()
        AppLock.sweep(app, keys)
        assertEquals(setOf(ONE.id), keys.left)

        val real = store().get(null) as SharedPreferences
        try {
            store().set(null, app.getSharedPreferences("a store that lost everything", android.content.Context.MODE_PRIVATE))
            AppLock.sweep(app, keys)
            assertEquals("by an empty store", setOf(ONE.id), keys.left)
        } finally { store().set(null, real) }

        val item = Shared.json(Shared.lockedDevice(app)!!)
        real.edit().putString("device", """{"later":1}""").commit()
        AppLock.sweep(app, keys)
        assertEquals("by an item it can’t read", setOf(ONE.id), keys.left)
        real.edit().putString("device", item).commit()

        assertTrue(AppLock.turnOff(app, ONE, key))
        AppLock.sweep(app, keys)
        assertEquals("by the write that turned it off", setOf(ONE.id), keys.left)
        started()
        AppLock.sweep(app, keys)
        assertEquals(emptySet<String>(), keys.left)
    }

    /* Another account came in from a file picker. Fails if its pair goes under the last one's lock, or if a check begun for one locks the other. */
    @Test
    fun aLockIsItsAccountsAlone() {
        val before = Shared.session(app)!!
        assertTrue(AppLock.turnOn(app, before, ONE, key))
        val theirs = randomBytes(32u)
        val other = "99999999-2222-4333-8444-555555555555"
        Shared.writeDevice(app, deviceRemember(other, theirs, 1uL, 1uL, UUID.randomUUID().toString()), signsIn = true)
        assertArrayEquals(theirs, Shared.openDevice(app)!!.let { deviceRestore(it.bundle, it.deviceKey) })
        assertEquals(AppLock.State.OFF, AppLock.look(app))
        assertFalse(AppLock.turnOn(app, before.copy(token = "earlier"), TWO, key))
        // A change of accounts stopped halfway: the session is one account's, the pair another's.
        assertFalse(AppLock.turnOn(app, before, TWO, key))
        assertNull(Shared.lockedDevice(app))
    }

    /* Fails if an item of neither shape is taken for a lock that is off: a changed pair would be written over it in the clear. */
    @Test
    fun anItemItCantReadCountsAsLocked() {
        (store().get(null) as SharedPreferences).edit().putString("device", """{"later":1}""").commit()
        val pair = deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString())
        assertTrue(AppLock.isOn(app))
        org.junit.Assert.assertThrows(AppLocked::class.java) { AppLock.requireOpen(app) }
        org.junit.Assert.assertThrows(AppLocked::class.java) { Shared.writeDevice(app, pair) }
        Shared.writeDevice(app, pair, signsIn = true)
        assertFalse(AppLock.isOn(app))
        assertArrayEquals(server.accountKey, accountKey())
    }

    /* Fails if a password changed as the app locks leaves the phone with a pair that no longer opens the account. */
    @Test
    fun aChangeOnItsWayKeepsTheKeyUntilItsPairIsStored() {
        val next = randomBytes(32u)
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        AppLock.changingPair(app) {
            AppLock.lock(app)
            assertEquals(AppLock.State.COVERED, AppLock.look(app))
            Shared.writeDevice(app, deviceRemember(server.userId, next, 1uL, 2uL, UUID.randomUUID().toString()))
        }
        assertEquals(AppLock.State.LOCKED, AppLock.look(app))
        assertTrue(AppLock.unlock(app, ONE, key))
        assertArrayEquals(next, accountKey())
    }

    /*
     * An editor keeps the keys behind the lock screen while the hourly check runs with the open drive. Fails if it begins a family
     * folder's key change then, if one begun before is left halfway, or if the unlock doesn't find what is still owed.
     */
    @Test
    fun noKeyChangeBeginsBehindTheLockScreen() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val deep = server.file(server.folder(family.rootId, "Trips"), "Packing.txt", "deep".toByteArray())
        val vault = vault()
        assertTrue(vault.families.sync(family.summary) is com.hushos.app.data.families.FamilyState.Accepted)
        vault.listChildren(family.rootId, family.workspaceId)
        family.replaceKeys()
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val done = AppLock.keepsWork { false }
        val check = { com.hushos.app.data.FamilyWalkWork.run(app, vault, stop = {}) }
        try {
            server.beforeAnswer = { _, path -> if (path.startsWith("groups/")) AppLock.lock(app) }
            check()
            assertEquals(AppLock.State.COVERED, AppLock.look(app))
            assertEquals("begun behind the lock screen", 0, server.rotationBatches.size)
            assertTrue(server.running(family.rootId))

            server.beforeAnswer = null
            assertTrue(AppLock.unlock(app, ONE, key))
            server.rotationBatch = 1
            server.beforeRotationSend = { AppLock.lock(app) }
            check()
            assertEquals(AppLock.State.COVERED, AppLock.look(app))
            assertFalse("left halfway", server.running(family.rootId))
            assertEquals(100L, server.node(deep).keyEpoch)
        } finally {
            server.beforeAnswer = null
            server.beforeRotationSend = null
            done()
        }
    }

    /*
     * Locked with the drive open. Fails if a vault from before still answers, if one made after does, if the kept files' list or a
     * readable copy stays, or if the lock ends the session or lets go of a family folder.
     */
    @Test
    fun aLockTakesTheOpenedDrive() {
        val file = server.file(server.root, "zebra.txt", "one".toByteArray())
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val vault = vault()
        assertTrue(vault.buildCatalogue())
        vault.familyEpochs["folder"] = 1L to "open"
        val copy = File(app.cacheDir, "opened/${UUID.randomUUID()}/zebra.txt").apply { parentFile!!.mkdirs(); writeText("one") }
        val listed = File(app.cacheDir, "links/${UUID.randomUUID()}/zebra.txt").apply { parentFile!!.mkdirs(); writeText("one") }
        val kit = File(app.cacheDir, "kit/words.txt").apply { parentFile!!.mkdirs(); writeText("one") }
        var told = 0
        vault.whenEnded { told++ }

        AppLock.lock(app)
        assertEquals(AppLock.State.LOCKED, AppLock.state.value)
        for (ask in listOf<() -> Any?>({ vault.unlockAccount() }, { vault.resolve(file) }, { vault.list(server.root) }, { vault.sync() }, { vault.createFolder("later", server.root) }))
            assertThrows(SessionEnded::class.java) { ask() }
        assertThrows(AppLocked::class.java) { Vault.of(app, Shared.session(app)!!) }
        // One begun before the lock and made after it has nothing to open with.
        assertThrows(SessionEnded::class.java) { Vault(app, DriveApi(Shared.session(app)!!)).list(server.root) }
        assertFalse(copy.exists() || listed.exists() || kit.exists())
        assertFalse(KeptLists.isRead(app))
        assertEquals(1, told)
        assertEquals("the folder was let go of", 1L to "open", vault.familyEpochs["folder"])
        assertNotNull(Shared.session(app))

        assertTrue(AppLock.unlock(app, ONE, key))
        assertTrue(vault().buildCatalogue())
        assertEquals("zebra.txt", vault().resolve(file).name)
        assertThrows(SessionEnded::class.java) { vault.resolve(file) }
    }

    /*
     * On the main thread a lock leaves its closing and deleting to another, and the unlock comes before that ran. Fails if the main
     * thread waits for it, if a drive from before is open beside the new one, or if what the unlock opened is let go of in its place.
     */
    @Test
    fun anUnlockComesAfterAllOfTheLockBeforeIt() {
        val later = ArrayList<() -> Unit>()
        AppLock.aside = { later += it }
        fun copy() = File(app.cacheDir, "opened/${UUID.randomUUID()}/zebra.txt").apply { parentFile!!.mkdirs(); writeText("one") }
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val before = vault().also { it.unlockAccount() }
        val read = copy()
        AppLock.lock(app)
        assertEquals(AppLock.State.LOCKED, AppLock.state.value)
        assertThrows(AppLocked::class.java) { Vault.of(app, Shared.session(app)!!) }
        assertTrue("on the main thread", read.exists())

        assertTrue(AppLock.unlock(app, ONE, key))
        assertThrows(SessionEnded::class.java) { before.unlockAccount() }
        assertFalse(read.exists())
        val after = vault()
        val next = copy()
        assertEquals(1, later.size)
        later.forEach { it() }
        assertArrayEquals(server.accountKey, after.unlockAccount())
        assertTrue(next.exists())
    }

    /* Fails if anything goes on holding a drive that a lock ended: with a large one, a phone would run out of memory after a few locks. */
    @Test
    fun aLockedDriveLeavesTheMemory() {
        server.file(server.root, "zebra.txt", "one".toByteArray())
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        // In a call of its own, for this one's frame holds nothing of it then.
        fun opened() = vault().let { vault ->
            assertTrue(vault.buildCatalogue())
            vault.sync()
            FamilySync(vault)
            WeakReference(vault)
        }
        val before = List(3) {
            opened().also {
                AppLock.lock(app)
                assertTrue(AppLock.unlock(app, ONE, key))
            }
        }
        val until = System.currentTimeMillis() + 10_000
        while (before.any { it.get() != null } && System.currentTimeMillis() < until) { System.gc(); Thread.sleep(20) }
        assertEquals("drives still held", 0, before.count { it.get() != null })
    }

    /*
     * An editor holds what isn't saved. Fails if the keys go before it is put away, or though it couldn't be; or if it is not tried
     * again.
     */
    @Test
    fun noKeyGoesBeforeWhatIsUnsavedIsPutAway() {
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val vault = vault().also { it.unlockAccount() }
        var room = false
        val opened = ArrayList<Boolean>()
        val done = AppLock.keepsWork { opened += runCatching { vault.unlockAccount() }.isSuccess; room }
        try {
            AppLock.lock(app)
            assertEquals(AppLock.State.COVERED, AppLock.state.value)
            assertArrayEquals(server.accountKey, vault.unlockAccount())
            room = true
            AppLock.entered(app)
            assertEquals(AppLock.State.LOCKED, AppLock.state.value)
            assertEquals(listOf(true, true), opened)
            assertThrows(SessionEnded::class.java) { vault.unlockAccount() }
        } finally { done() }
    }

    /*
     * One lock is still putting work away when the person unlocks, and the next lock can't put it away. Fails if the first one ends
     * the second, and drops the keys over what isn't saved.
     */
    @Test
    fun aSlowLockEndsNoLaterOne() {
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        var asked = 0
        val done = AppLock.keepsWork {
            if (++asked > 1) return@keepsWork false
            assertTrue(AppLock.unlock(app, ONE, key))
            AppLock.lock(app)
            true
        }
        try {
            AppLock.lock(app)
            assertEquals(2, asked)
            assertEquals(AppLock.State.COVERED, AppLock.look(app))
        } finally { done() }
    }

    /*
     * The app leaves while the lock is being turned on, which reads every kept file. Fails if that absence is forgotten, and whoever
     * picks the phone up is let in; or if one that ended in a sign-in still counts.
     */
    @Test
    fun leavingWhileItIsTurnedOnCounts() {
        assertNull(AppLock.left(app))
        now += 20_000
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        assertEquals("from when it began", 40_000L, AppLock.rest(app))
        now += 40_000
        assertEquals(AppLock.State.LOCKED, AppLock.entered(app))

        val pair = deviceRemember(server.userId, server.accountKey, 1uL, 2uL, UUID.randomUUID().toString())
        Shared.writeDevice(app, pair, signsIn = true)
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, TWO, key))
        assertEquals(AppLock.State.OPEN to null, AppLock.look(app) to AppLock.rest(app))

        Shared.writeLockAfter(app, LockAfter.AT_ONCE)
        AppLock.lock(app)
        Shared.writeDevice(app, pair, signsIn = true)
        AppLock.left(app)
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        assertEquals("at once", AppLock.State.LOCKED, AppLock.state.value)
    }

    /* Away for just under and just over each choice. Fails if it asks early, asks late, or a time set back gives it longer. */
    @Test
    fun itLocksWhenItSays() {
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        for (after in LockAfter.entries) {
            Shared.writeLockAfter(app, after)
            fun away(ms: Long): AppLock.State {
                AppLock.unlock(app, ONE, key)
                AppLock.entered(app)
                AppLock.left(app)
                now += ms
                return AppLock.entered(app)
            }
            val limit = after.minutes * 60_000L
            if (limit > 0) assertEquals("$after", AppLock.State.OPEN, away(limit - 1))
            assertEquals("$after", AppLock.State.LOCKED, away(limit))
            assertEquals("$after, the clock back", AppLock.State.LOCKED, away(-1))
        }
        // A choice garbled on the disk, or a later version's: never more time than was chosen.
        for (garbled in listOf("{", """{"after":"NEVER","userId":"${Shared.session(app)!!.userId}"}""", """{"after":"FIFTEEN"}""")) {
            val prefs = store().get(null) as SharedPreferences
            val name = prefs.all.entries.single { "FIFTEEN" in it.value.toString() }.let { it.key to it.value as String }
            prefs.edit().putString(name.first, garbled).commit()
            assertEquals(garbled, LockAfter.AT_ONCE, Shared.lockAfter(app))
            prefs.edit().putString(name.first, name.second).commit()
        }
        // Another account signs in here: the last one's fifteen minutes aren't its own.
        val session = Shared.session(app)!!
        Shared.writeSession(app, session.copy(userId = "99999999-2222-4333-8444-555555555555"))
        assertEquals(LockAfter.ONE, Shared.lockAfter(app))
        Shared.writeSession(app, session)
        assertEquals(LockAfter.FIFTEEN, Shared.lockAfter(app))
        Shared.writeDevice(app, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()), signsIn = true)
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, TWO, key))
        assertEquals("turned on again after a sign-in in the check's place, the absence before it is over", AppLock.State.OPEN, AppLock.look(app))

        AppLock.left(app)
        now += Shared.lockAfter(app).minutes * 60_000L
        assertThrows("before anything looked", AppLocked::class.java) { Shared.device(app) }
    }

    /*
     * Unlocked while the lock is still letting go of what was open. Fails if that takes what the unlock opened, or leaves the app
     * shown as locked over an open drive.
     */
    @Test
    fun anUnlockWaitsForALockUnderWay() {
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        val opened = File(app.cacheDir, "kit/opened.pdf")
        var unlocking: Thread? = null
        val before = Vault(app, DriveApi(Shared.session(app)!!))
        before.whenEnded {
            unlocking = Thread {
                AppLock.unlock(app, ONE, key)
                opened.parentFile!!.mkdirs()
                opened.writeText("opened after")
            }.apply { start(); join(500) }
        }
        AppLock.lock(app)
        assertTrue(before.closed)
        unlocking!!.join(10_000)
        assertTrue(opened.exists())
        assertEquals(AppLock.State.OPEN, AppLock.state.value)
    }

    /*
     * Its own pickers and the camera. Fails if one locks it within five minutes, holds it open longer, or if one that never opened
     * counts for a leaving later on.
     */
    @Test
    fun itsOwnPickersAreNoLeaving() {
        assertTrue(AppLock.turnOn(app, Shared.session(app)!!, ONE, key))
        Shared.writeLockAfter(app, LockAfter.AT_ONCE)
        val limit = 5 * 60_000L
        AppLock.goingOut()
        assertEquals(limit, AppLock.left(app))
        now += limit - 1
        assertEquals(AppLock.State.OPEN, AppLock.entered(app))
        AppLock.goingOut()
        AppLock.left(app)
        now += limit
        assertEquals(AppLock.State.LOCKED, AppLock.entered(app))

        AppLock.unlock(app, ONE, key)
        AppLock.goingOut()
        now += 11_000
        assertNull(AppLock.left(app))
        assertEquals(AppLock.State.LOCKED, AppLock.state.value)
    }
}
