package com.hushos.app.data.transfers

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.lifecycle.viewModelScope
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.account.LockName
import com.hushos.app.data.drive.Places
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.sync
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.freshMirror
import com.hushos.app.ui.drive.SaveViewModel
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.cancel
import kotlinx.coroutines.job
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/*
 * Save to HushOS into a family folder (SaveTargets), through the real Vault, GroupsApi and the core's area ledger against
 * FakeDrive serving rosters the core signs: Maya is in the Lindqvist family and shares a file from another app. What the
 * queue is handed is what these tests check: the folder, and the family and workspace its job opens before it seals.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SaveTargetsTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val context: Context get() = RuntimeEnvironment.getApplication()

    /* What the queue was handed: the copy, the name, the folder and the family. */
    private data class Queued(val name: String, val folderId: String, val family: TransferQueue.Family?)
    private val queued = ArrayList<Queued>()
    private val queue: (File, String, String?, String, TransferQueue.Family?) -> Unit = { _, name, _, folderId, family -> queued.add(Queued(name, folderId, family)) }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "save-targets-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(family.mayaManages()))
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun sheet(phone: FamilyFixture.Phone = family.phone()) = SaveTargets(phone.vault, phone.sync) { Shared.session(context) }
    private fun shared(name: String = "receipt.pdf") = SaveTargets.Outgoing(File(context.cacheDir, "shared-" + System.nanoTime()).apply { writeText("pdf") }, name, "application/pdf")

    /*
     * The family Maya is in is offered by its name, with its folder, and a save there is queued as that family's upload in
     * the folder's own workspace. Fails if a family folder is queued without its family (the job would seal under the
     * personal keys) or under another workspace than the folder's.
     */
    @Test
    fun aFamilyFolderIsOfferedAndQueuedAsItsFamilysUpload() {
        val sheet = sheet()
        val offered = sheet.families()
        assertEquals(listOf("Lindqvist family"), offered.map { it.name })
        val folder = offered.single().folders.single()
        assertEquals(family.rootId, folder.id)
        assertEquals(TransferQueue.Family(family.groupId, family.workspaceId.lowercase()), folder.family)
        assertEquals(listOf("receipt.pdf"), sheet.save(folder, listOf(shared()), queue))
        assertEquals(listOf(Queued("receipt.pdf", family.rootId, TransferQueue.Family(family.groupId, family.workspaceId.lowercase()))), queued)
    }

    /*
     * Maya is removed from the family after the sheet listed it. The save checks the family again: nothing is queued, it
     * says she isn't in the family any more, and the family is no longer offered. Fails if a removed family's folder is
     * still uploaded to, or still offered.
     */
    @Test
    fun aFamilyRemovedMidSheetIsNeitherQueuedNorOffered() {
        val sheet = sheet()
        val folder = sheet.families().single().folders.single()
        family.notMember = true
        val refused = runCatching { sheet.save(folder, listOf(shared()), queue) }.exceptionOrNull()
        assertEquals(FamilyWords.NOT_IN_FAMILY, (refused as FamilyFailure).message)
        assertTrue("nothing queued", queued.isEmpty())
        assertTrue("not offered again", sheet.families().isEmpty())
    }

    /*
     * Another account signs in while the sheet is open (or Maya signs out). Nothing is listed or queued under the
     * session the sheet began in, into either drive. Fails if a sheet saves the last account's files into its folders
     * under the next account, or lists the last account's families.
     */
    @Test
    fun anAccountSwitchedMidSheetQueuesNothing() {
        val phone = family.phone()
        val own = phone.vault.rootId
        val sheet = sheet(phone)
        val folder = sheet.families().single().folders.single()
        Shared.writeSession(context, Shared.Session(server.origin, "another-token", "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", "other@example.org"))
        assertTrue(runCatching { sheet.save(folder, listOf(shared()), queue) }.exceptionOrNull() is SaveTargets.SessionEnded)
        assertTrue(runCatching { sheet.save(Places.Folder(own, "Files"), listOf(shared()), queue) }.exceptionOrNull() is SaveTargets.SessionEnded)
        assertTrue(runCatching { sheet.families() }.exceptionOrNull() is SaveTargets.SessionEnded)
        assertTrue("nothing queued", queued.isEmpty())
    }

    /*
     * Your own drive's folder is queued as your own upload, never as a family's, and a name the folder holds gets " (2)".
     * Fails if your own drive's save is handed a family (its job would open a family for a personal folder) or overwrites.
     */
    @Test
    fun yourOwnFolderIsQueuedAsYourOwnUpload() {
        val phone = family.phone()
        val own = phone.vault.rootId
        sheet(phone).save(Places.Folder(own, "Files"), listOf(shared("a.txt"), shared("a.txt")), queue)
        assertEquals(listOf(Queued("a.txt", own, null), Queued("a (2).txt", own, null)), queued)
    }

    /*
     * The disk refuses the second of two files of one name, and Save is pressed again before the first has landed. Fails if both
     * go up under that name.
     */
    @Test
    fun aNameAnEarlierTryQueuedIsTaken() {
        val own = Places.Folder(family.phone().vault.rootId, "Files")
        val sheet = sheet()
        var room = 1
        val filling: (File, String, String?, String, TransferQueue.Family?) -> Unit = { copy, name, mime, folderId, group ->
            if (room-- <= 0) throw TransferQueue.NotQueued(null)
            queue(copy, name, mime, folderId, group)
        }
        assertTrue(runCatching { sheet.save(own, listOf(shared("a.txt"), shared("a.txt")), filling) }.exceptionOrNull() is TransferQueue.NotQueued)
        sheet.save(own, listOf(shared("a.txt")), queue)
        assertEquals(listOf("a.txt", "a (2).txt"), queued.map { it.name })
    }

    /*
     * The folder last saved into is remembered with its family, and only whole: a family folder's id without its family
     * (or the other way round) is no folder to offer. Fails if a family folder comes back as one of your own drive.
     */
    @Test
    fun theLastFolderKeepsItsFamily() {
        Places.used(context, Places.Folder(family.rootId, "Photos", family.groupId, family.workspaceId))
        assertEquals(Places.Folder(family.rootId, "Photos", family.groupId, family.workspaceId), Places.last(context))
        Places.used(context, "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e", "Files")
        assertNull(Places.last(context)!!.family)
        context.getSharedPreferences(Places.PREFS, Context.MODE_PRIVATE).edit().putString("last-folder", family.rootId).putString("last-folder-group", family.groupId).commit()
        assertNull("half a family's is none", Places.last(context))
    }

    /* receipt.pdf shared to a sheet while App lock is on. A lock closes the drive at once, and `unlock` is the phone's check, passed. */
    private fun sharedUnderLock(body: (SaveViewModel, unlock: () -> Unit) -> Unit) {
        freshMirror()
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        val name = LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val key = com.hushos.core.randomBytes(32u)
        val uri = Uri.parse("content://shared/receipt.pdf")
        shadowOf(context.contentResolver).registerInputStreamSupplier(uri) { "pdf".byteInputStream() }
        val aside = AppLock.aside
        val sheet = SaveViewModel(RuntimeEnvironment.getApplication())
        try {
            AppLock.aside = { it() }
            assertTrue(AppLock.turnOn(context, Shared.session(context)!!, name, key))
            sheet.start(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uri))
            body(sheet) { assertTrue(AppLock.unlock(context, name, key)) }
        } finally {
            server.beforeAnswer = null
            AppLock.aside = aside
            AppLock.forget()
            sheet.viewModelScope.cancel()
        }
    }

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (true) {
            shadowOf(Looper.getMainLooper()).idle()
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError(what)
            Thread.sleep(20)
        }
    }

    private fun jobs() = WorkManager.getInstance(context).getWorkInfosByTag(TransferQueue.TAG).get()

    /* Whatever the sheet had under way has ended; its look at the lock goes on for ever. */
    private fun settled(sheet: SaveViewModel) = eventually("nothing under way") { sheet.viewModelScope.coroutineContext.job.children.count() == 1 }

    private fun familyFolder(sheet: SaveViewModel): Places.Folder {
        eventually("its families") { sheet.families.isNotEmpty() && sheet.canSave }
        settled(sheet)
        return sheet.families.single().folders.single()
    }

    /* The one job is that family's upload into that very folder. */
    private fun queuedForTheFamily() {
        eventually("queued") { jobs().isNotEmpty() }
        assertTrue("as that family's", jobs().single().tags.containsAll(listOf("family:${family.groupId.lowercase()}", TransferQueue.INTO + family.rootId)))
    }

    /* Save into the family folder is pressed and has to wait: the app locked before the family could be checked. */
    private fun waitsForTheUnlock(sheet: SaveViewModel) {
        sheet.folder = familyFolder(sheet)
        sheet.save()
        AppLock.lock(context)
        settled(sheet)
        assertEquals(Triple(SaveViewModel.Phase.LOCKED, null, 0), Triple(sheet.phase, sheet.folder, jobs().size))
    }

    /*
     * Save into a family folder is pressed, and the app locks and closes the drive before the family could be checked. Fails if it is
     * queued unchecked, or if the save doesn't go on by itself after the unlock, into that very folder.
     */
    @Test
    fun aFamilysSavePressedBeforeALockGoesOnAfterTheUnlock() = sharedUnderLock { sheet, unlock ->
        waitsForTheUnlock(sheet)
        assertEquals("pdf", sheet.items.single().copy!!.readText())
        unlock()
        queuedForTheFamily()
    }

    /* The lock cuts off the request the save is waiting for, which then looks like a lost connection. Fails if the save is lost for it. */
    @Test
    fun aSaveWhoseListOfFamiliesTheLockCutsOffGoesOn() = cutOff { it == "groups" }

    /* The same with the family itself being checked: its check ends as one that got no answer. */
    @Test
    fun aSaveWhoseFamilyCheckTheLockCutsOffGoesOn() = cutOff { it.startsWith("groups/") }

    private fun cutOff(request: (String) -> Boolean) = sharedUnderLock { sheet, unlock ->
        sheet.folder = familyFolder(sheet)
        val (asked, go) = CountDownLatch(1) to CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (request(path)) { asked.countDown(); go.await(60, TimeUnit.SECONDS) } }
        try {
            sheet.save()
            eventually("asked") { asked.count == 0L }
            AppLock.lock(context)
        } finally { go.countDown() }
        settled(sheet)
        assertEquals(SaveViewModel.Phase.LOCKED to 0, sheet.phase to jobs().size)
        server.beforeAnswer = null
        unlock()
        queuedForTheFamily()
    }

    /* The session was replaced by the time the lock opens. Fails if the save that waited is queued under the next one. */
    @Test
    fun aFamilysSaveThatWaitedIsNoOtherSessions() = sharedUnderLock { sheet, unlock ->
        waitsForTheUnlock(sheet)
        replaceSession()
        unlock()
        settled(sheet)
        assertEquals(SaveViewModel.Phase.SIGNED_OUT to 0, sheet.phase to jobs().size)
    }

    /* The same for the own folder, whose save is kept only where the session went before it was handed over. */
    @Test
    fun anOwnSaveThatWaitedIsNoOtherSessions() = sharedUnderLock { sheet, unlock ->
        eventually("open") { sheet.folder != null && sheet.canSave }
        settled(sheet)
        sheet.save()
        AppLock.lock(context)
        replaceSession()
        settled(sheet)
        assertEquals(SaveViewModel.Phase.LOCKED to 0, sheet.phase to jobs().size)
        unlock()
        settled(sheet)
        assertEquals(SaveViewModel.Phase.SIGNED_OUT to 0, sheet.phase to jobs().size)
    }

    /* Signed in again, as the same person: the server takes it, and it is another session all the same. */
    private fun replaceSession() {
        val again = Shared.session(context)!!.let { it.copy(token = "again-" + it.token) }
        server.renewed.add(again.token)
        Shared.writeSession(context, again)
    }

    /* The folder last added to can't be looked up after the unlock. Fails if the save that waited, into another one, is lost for that. */
    @Test
    fun aSaveThatWaitedNeedsNoOtherFolder() {
        val other = java.util.UUID.randomUUID().toString()
        Places.used(context, Places.Folder(other, "Taxes"))
        sharedUnderLock { sheet, unlock ->
            waitsForTheUnlock(sheet)
            server.beforeAnswer = { _, path -> if (other in path) throw java.io.IOException("no network") }
            unlock()
            queuedForTheFamily()
        }
    }

    /*
     * There is no connection after the unlock, so the family can't be checked. Fails if the sheet says nothing, or stands on another
     * folder than the one Save was pressed for.
     */
    @Test
    fun aSaveThatWaitedStaysOnItsFolderWithoutAConnection() {
        Places.used(context, Places.Folder(server.root, "Taxes"))
        sharedUnderLock { sheet, unlock ->
            waitsForTheUnlock(sheet)
            server.beforeAnswer = { _, _ -> throw java.io.IOException("no network") }
            unlock()
            eventually("said") { sheet.problem != null }
            settled(sheet)
            assertEquals(Triple(SaveViewModel.Phase.READY, family.rootId, 0), Triple(sheet.phase, sheet.folder?.id, jobs().size))
            server.beforeAnswer = null
            sheet.save()
            queuedForTheFamily()
        }
    }

    /*
     * The file is saved while a family is still being checked for the picker, and the lock cuts that check off. Fails if the sheet,
     * done, comes back for it: locked, or open again after the unlock.
     */
    @Test
    fun aSavedSheetStaysDone() = sharedUnderLock { sheet, unlock ->
        val (asked, go) = CountDownLatch(1) to CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.startsWith("groups/")) { asked.countDown(); go.await(60, TimeUnit.SECONDS) } }
        try {
            eventually("open, the family being checked") { sheet.folder != null && sheet.canSave && asked.count == 0L }
            sheet.save()
            eventually("saved") { sheet.phase == SaveViewModel.Phase.DONE || sheet.phase == SaveViewModel.Phase.ASK }
            val done = sheet.phase
            AppLock.lock(context)
            go.countDown()
            settled(sheet)
            assertEquals("with the family's check over", done, sheet.phase)
            unlock()
            settled(sheet)
            assertEquals(done to 1, sheet.phase to jobs().size)
        } finally { go.countDown() }
    }

    /* The app locks between two files being queued. Fails if the second is left out, or the first goes twice. */
    @Test
    fun aLockBetweenTwoFilesLeavesNoneOut() {
        val lock = LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val aside = AppLock.aside
        try {
            AppLock.aside = { it() }
            assertTrue(AppLock.turnOn(context, Shared.session(context)!!, lock, com.hushos.core.randomBytes(32u)))
            val phone = family.phone()
            val sheet = sheet(phone)
            val folder = sheet.families().single().folders.single()
            sheet.save(folder, listOf(shared("One.pdf"), shared("Two.pdf"))) { copy, name, mime, into, of -> queue(copy, name, mime, into, of); AppLock.lock(context) }
            assertTrue("closed since the first", phone.vault.locked)
            assertEquals(listOf("One.pdf", "Two.pdf"), queued.map { it.name })
        } finally { AppLock.aside = aside; AppLock.forget() }
    }
}
