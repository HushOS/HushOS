package com.hushos.app.data.account

import com.hushos.app.data.drive.KeptOwed
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.SaveRunJournal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/*
 * One account's files must never show to the next account on this phone: decrypted
 * kept files, files opened or fetched for the Files app, decrypted thumbnails, the
 * queue's copies, the parents index, and the stores behind them.
 */
class AccountStoreTest {
    private lateinit var files: File
    private lateinit var cache: File
    private lateinit var noBackup: File
    private var storesForgotten = 0
    private lateinit var store: AccountStore

    /* What account A leaves on the phone after keeping, opening and uploading. */
    private val aliceFiles get() = listOf(
        File(files, "offline/node-a/version-1/Tax return.pdf"),
        // A kept folder: its record and a file that came with it.
        File(files, "offline/folders.json"),
        File(files, "offline/failures.json"),
        File(files, "offline/node-e/version-4/Payslip March.pdf"),
        File(files, "queue/job-1/Holiday.jpg"),
        File(files, "files-parents.json"),
        File(files, "files-parents.json.next"),
        // The names of queued transfers, kept out of WorkManager's database.
        File(files, JobNames.FILE),
        File(files, JobNames.STAGED),
        // Upload ids the server still holds reserved: the next account's session can't settle them.
        File(files, Reservations.FILE),
        File(cache, "opened/node-a/version-1/Tax return.pdf"),
        File(cache, "files/node-b/version-2"),
        File(cache, "thumbnails/node-c"),
        File(cache, "links/node-d/version-3/Shared.pdf"),
        File(cache, "staged/123/Upload.bin"),
        File(cache, "kit/hushos-recovery-kit.txt"),
        // The rollback marks, sealed, and the plaintext ones an earlier version kept across sign-outs.
        File(noBackup, "marks/dm3BIs9g8rvG3OeM5lsOQA.json"),
        File(noBackup, "settings-seen.json"),
        // An editor's draft, sealed.
        File(noBackup, "drafts/AoryqQ4hNnH9KklxFbvPsw.json"),
    )

    @Before
    fun setUp() {
        val root = Files.createTempDirectory("account-store").toFile()
        files = File(root, "files")
        cache = File(root, "cache")
        noBackup = File(root, "no_backup")
        storesForgotten = 0
        store = AccountStore(files, cache, noBackup) { storesForgotten++ }
    }

    /* Alice's files, written after her sign-in; only what happens afterwards is counted. */
    private fun leaveAlicesData() {
        aliceFiles.forEach { it.parentFile!!.mkdirs(); it.writeText("decrypted") }
        storesForgotten = 0
    }

    @Test
    fun anotherAccountSigningInRemovesTheFirstAccountsData() {
        store.claim("alice")
        leaveAlicesData()
        store.claim("bob")
        for (file in aliceFiles) assertFalse("$file survived another account's sign-in", file.exists())
        assertEquals(1, storesForgotten)
        assertEquals("bob", store.owner())
    }

    @Test
    fun theSameAccountSigningInAgainKeepsWhatItKept() {
        // Its session ended (a password changed elsewhere) and it signs back in: kept files stay.
        store.claim("alice")
        leaveAlicesData()
        store.claim("ALICE")
        for (file in aliceFiles) assertTrue("$file was lost on the same account's sign-in", file.exists())
        assertEquals(0, storesForgotten)
    }

    /*
     * The app was stopped partway through a sign-out, or the disk kept the session. Fails if nothing says so at the next start,
     * if the files stay because the session did, or if it passes for done before the session went.
     */
    @Test
    fun aSignOutCutShortIsKnownUntilItIsFinished() {
        store.claim("alice")
        leaveAlicesData()
        assertTrue(runCatching { store.leave { throw InterruptedException("stopped") } }.isFailure)
        assertTrue("nothing says the account is leaving", AccountStore.leaving(files))
        assertFalse("done with the session still on disk", AccountStore(files, cache, noBackup).leave { false })
        for (file in aliceFiles) assertFalse("$file waits for the session to go", file.exists())
        assertTrue("forgotten with the session still on disk", AccountStore.leaving(files))
        assertTrue(store.leave { true })
        assertFalse("still leaving", AccountStore.leaving(files))
    }

    /* The disk refuses to delete one of the files. Fails if the sign-out passes for done with it still there, so that nothing tries again. */
    @Test
    fun aFileThatCouldNotBeDeletedKeepsTheSignOutOwed() {
        for (file in listOf(File(cache, "opened/node-a/version-1/Tax return.pdf"), File(noBackup, "drafts/AoryqQ4hNnH9KklxFbvPsw.json"))) {
            store.claim("alice")
            leaveAlicesData()
            file.parentFile!!.setWritable(false)
            try {
                assertFalse("$file is still here", store.leave { true })
                assertTrue("the disk let it go", file.exists())
                for (other in aliceFiles - file) assertFalse("$other waits for $file", other.exists())
                assertTrue("forgotten", AccountStore.leaving(files))
            } finally {
                file.parentFile!!.setWritable(true)
            }
            assertTrue(store.leave { true })
            assertFalse(file.exists() || AccountStore.leaving(files))
        }
    }

    /*
     * The disk refuses to delete a kept file, or to say what is in its folder: that holds up nobody. Everything else goes, the
     * next account signs in, and what is left stays marked as the last one's. The next sign-in tries it again, whoever's it is,
     * and takes nothing the account now here kept since. Fails if the sign-out isn't through for it, if a sign-in takes the mark
     * away, or if one leaves files that can go by then.
     */
    @Test
    fun aKeptFileThatCouldNotBeDeletedStaysOwedThroughASignIn() {
        val file = File(files, "offline/node-a/version-1/Tax return.pdf")
        for (locked in listOf<(File, Boolean) -> Boolean>(File::setWritable, File::setReadable)) {
            store.claim("alice")
            leaveAlicesData()
            assertTrue(locked(file.parentFile!!, false))
            try {
                assertTrue(store.leave { true })
                assertTrue(store.claim("bob"))
                for (other in aliceFiles - file) assertFalse("$other waits for $file", other.exists())
                assertTrue("nothing says whose it is", KeptOwed.stands(files))
            } finally { locked(file.parentFile!!, true) }
            assertTrue(store.claim("bob"))
            assertFalse(file.exists() || KeptOwed.stands(files))
            file.parentFile!!.mkdirs()
            file.writeText("bob's")
            assertTrue(store.claim("bob"))
            assertEquals("bob's", file.readText())

            // And once they can go, the first to sign in finds them gone.
            assertTrue(locked(file.parentFile!!, false))
            try { assertTrue(store.leave { true } && KeptOwed.stands(files)) } finally { locked(file.parentFile!!, true) }
            assertTrue(store.claim("alice"))
            assertFalse(file.exists() || KeptOwed.stands(files))
        }
    }

    /*
     * Nor does it take the mark that says so: then nothing kept is deleted, the sign-out isn't through, and nobody signs in over
     * it. Fails if a kept file goes with nothing to say what was left, or if the next account signs in to it.
     */
    @Test
    fun aWipeThatCouldNotBeMarkedTakesNothingKeptAndLetsNobodyIn() {
        store.claim("alice")
        leaveAlicesData()
        val kept = File(files, "offline/node-a/version-1/Tax return.pdf")
        assertTrue(files.setWritable(false))
        try {
            assertFalse(store.claim("bob"))
            assertFalse(store.leave { true })
            assertTrue(kept.exists())
        } finally { files.setWritable(true) }
        assertTrue(store.claim("bob"))
        assertFalse(kept.exists())
        assertEquals("bob", store.owner())
    }

    /*
     * The disk doesn't say whose data is here: nobody is let in, Alice neither, and nothing goes. Once it does, she finds what she
     * kept. Fails if a record that can't be read passes for none, or for somebody else's.
     */
    @Test
    fun aPhoneThatCantSayWhoseItIsLetsNobodyIn() {
        store.claim("alice")
        leaveAlicesData()
        val owner = File(files, "account-owner")
        assertTrue(owner.setReadable(false))
        try {
            assertFalse(store.isKnown())
            for (user in listOf("bob", "alice")) assertFalse(user, store.claim(user) || store.adopt(user))
        } finally { owner.setReadable(true) }
        for (file in aliceFiles) assertTrue("$file went", file.exists())
        assertEquals(0, storesForgotten)
        // Told again: a session of somebody else's still opens nothing, and takes nothing.
        assertFalse(store.adopt("bob"))
        assertEquals("alice", store.owner())
        assertTrue(store.adopt("alice") && store.claim("alice"))
        for (file in aliceFiles) assertTrue(file.exists())
    }

    /* Whether something is owed can't be told: nothing is taken for the last account's, and nothing is opened either. */
    @Test
    fun aMarkThatCantBeToldDeletesNothing() {
        store.claim("alice")
        leaveAlicesData()
        assertTrue(files.setExecutable(false))
        try {
            assertTrue(KeptOwed.stands(files))
            KeptOwed.looked = { throw AssertionError("it goes about deleting") }
            KeptOwed(files).clear()
        } finally {
            KeptOwed.looked = null
            files.setExecutable(true)
        }
        assertFalse(KeptOwed.stands(files))
        assertTrue(File(files, "offline/node-a/version-1/Tax return.pdf").exists())
    }

    @Test
    fun dataNobodyIsRecordedAsOwningIsRemovedBeforeASignIn() {
        // Kept before the owner was recorded (an older version signed out without wiping).
        leaveAlicesData()
        store.claim("bob")
        for (file in aliceFiles) assertFalse("$file of an unknown account survived", file.exists())
    }

    /* A save-run journal's staging file a write left (a failed write, or the process gone mid-write) goes with the account. */
    @Test
    fun signingOutRemovesASaveRunsLeftoverStagingFile() {
        store.claim("alice")
        val staging = File(files, SaveRunJournal.STAGING).apply { parentFile!!.mkdirs(); writeText("[]") }
        store.wipe()
        assertFalse(staging.exists())
        // And a journal opened over a leftover one drops it at once.
        val left = File(files, SaveRunJournal.STAGING).apply { parentFile!!.mkdirs(); writeText("[]") }
        SaveRunJournal(File(files, SaveRunJournal.FILE), SaveRunJournal.Epoch())
        assertFalse(left.exists())
    }

    /*
     * A family folder's list state kept on this phone (removals still owed, the list's mark, key changes started) goes at
     * sign-out with everything else of the account. Fails if it is kept anywhere the wipe doesn't reach (the next account
     * would then send the last one's removals).
     */
    @Test
    fun signingOutRemovesFamilySharesStateOwedRemovalsIncluded() {
        store.claim("alice")
        val alice = "0a0a0a0a-0000-4000-8000-000000000001"
        val folder = "0b0b0b0b-0000-4000-8000-000000000002"
        val kept = com.hushos.app.data.families.FamilySharesStore.at(noBackup)
        val grant = com.hushos.app.data.families.Grant("0c0c0c0c-0000-4000-8000-000000000003", "link:x")
        kept.pend(alice, folder) { com.hushos.app.data.families.FamilyOwed(looks = listOf(com.hushos.app.data.families.FamilyLook(grant))) }
        kept.keepMark(alice, folder, com.hushos.core.FamilySharesMark(listOf(com.hushos.core.SeenList(1uL, 2uL, "d", listOf("r")))))
        assertEquals(listOf(folder), kept.owing(alice))
        store.wipe()
        val after = com.hushos.app.data.families.FamilySharesStore.at(noBackup)
        assertTrue("nothing owed after sign-out", after.owing(alice).isEmpty())
        assertEquals(null, after.read(alice, folder).mark)
    }

    @Test
    fun signingOutRemovesEverythingAndTheOwner() {
        store.claim("alice")
        leaveAlicesData()
        store.wipe()
        for (file in aliceFiles) assertFalse("$file survived sign-out", file.exists())
        assertEquals(1, storesForgotten)
        assertEquals(null, store.owner())
    }

    @Test
    fun aSessionFromBeforeTheStoreKeepsItsOwnData() {
        // Already signed in when this version first runs: nothing is wiped, and it is recorded.
        leaveAlicesData()
        store.adopt("alice")
        for (file in aliceFiles) assertTrue(file.exists())
        assertEquals("alice", store.owner())
        // Then someone else signs in: Alice's data goes.
        store.claim("bob")
        for (file in aliceFiles) assertFalse(file.exists())
    }

    /* Marks the store really kept (sealed, under a settings key) are gone after sign-out: the next sign-in reads none. */
    @Test
    fun signingOutLeavesNoRollbackMark() {
        val user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b"
        val keys: MarksKeys = { _, _ -> MarksKey(ByteArray(32) { 7 }, com.hushos.core.SettingsKeyEnvelope("n", "c")) }
        store.claim(user)
        SettingsMark(File(noBackup, SettingsMark.FOLDER), keys).recordIdentity(user, 3uL, 2u)
        SettingsMark.forgetRaised()
        assertEquals(3uL, SettingsMark(File(noBackup, SettingsMark.FOLDER), keys).read(user).identity)
        store.wipe()
        assertTrue("a mark survived sign-out", noBackup.walkTopDown().none { it.isFile })
        SettingsMark.forgetRaised()
        SettingsMark(File(noBackup, SettingsMark.FOLDER), keys).checkIdentity(user, 1uL, 1u)
    }

    @Test
    fun theNativeLibraryInTheCacheIsNotAccountData() {
        val jna = File(cache, "jna-123/libjnidispatch.so").also { it.parentFile!!.mkdirs(); it.writeText("lib") }
        store.claim("alice")
        store.claim("bob")
        assertTrue(jna.exists())
    }
}
