package com.hushos.app.data.drive

import com.hushos.app.data.drive.AsideFile.Why
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.vault.BackupOpener
import com.hushos.app.data.vault.FolderForSent
import com.hushos.app.data.vault.TakenIn
import com.hushos.app.data.vault.WaitingFile
import com.hushos.core.ContentKey
import com.hushos.core.DropDetails
import com.hushos.core.NewId
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/*
 * What strangers sent through Maya's links, on its way into her folders (the web's taking-in.test.ts): nobody she wasn't told
 * of sees it there, a damaged file never goes in, and none is dropped without a word.
 */
class TakingInTest {
    private val mine = "11111111-1111-4111-8111-111111111111"
    private val family = "22222222-2222-4222-8222-222222222222"
    private val inbox = "33333333-3333-4333-8333-333333333333"
    private val other = "44444444-4444-4444-8444-444444444444"
    private val link = "55555555-5555-4555-8555-555555555555"

    private data class Sent(val into: String, val names: List<String>, val audience: List<String>)

    /* The server, the drive and who can open it, as a round finds them. */
    private inner class Drive(vararg sent: WaitingFile) : TakingInParts {
        var files = sent.toList()
        var trashed = emptyList<String>()
        var openers = emptyList<BackupOpener>()
        var damaged = emptySet<String>()
        var unread = emptySet<String>()
        var frozen = emptySet<String>()
        var shut = emptySet<String>()
        var lost = emptySet<String>()
        var open = true
        var here = true
        /* What happens while the files are read, and while they are sealed. */
        var meanwhile: () -> Unit = {}
        var sealing: () -> Unit = {}
        var answer: (String) -> TakenIn = { TakenIn.Done(added = true) }
        val sent = ArrayList<Sent>()

        override fun stands() = here
        override suspend fun waiting(after: String?) =
            WaitingPage(listOf(WaitingPage.Link(link, mine, inbox, 1uL, "", listOf(inbox), trashed)), files.map { it.file }, null) to files
        override suspend fun writable(workspaceId: String) = open
        override suspend fun folder(at: FolderAt) = if (at.folderId in lost) throw ApiError(409, "This item is in the trash.", "trashed") else FolderForSent(
            NodeView(at.folderId, at.workspaceId, null, "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null, frozen = at.folderId in frozen),
            opens = at.folderId !in shut, names = listOf("a.pdf"),
        )
        override suspend fun openers(folder: NodeView) = openers
        override suspend fun prove(file: WaitingFile): Boolean {
            meanwhile()
            if (file.id in unread) throw IOException("timed out")
            return file.id !in damaged
        }
        override suspend fun takeIn(files: List<Pair<WaitingFile, String>>, folder: NodeView, audience: List<String>, beforeSend: suspend () -> Unit): List<TakenIn> {
            sealing()
            beforeSend()
            sent.add(Sent(folder.id, files.map { it.second }, audience))
            val answers = files.map { answer(it.first.id) }
            val done = files.zip(answers).filter { it.second is TakenIn.Done }.map { it.first.first.id }
            this.files = this.files.filterNot { it.id in done }
            return answers
        }
        override suspend fun landed(folder: NodeView) {}
    }

    private fun said(name: String?) = WaitingFile.Opened.Said(DropDetails(name, null, null, "Erik"), ContentKey(ByteArray(32), 1uL, 0u), NewId("", ""), NewId("", ""))
    private fun file(id: String, opened: WaitingFile.Opened = said("$id.pdf"), workspace: String = mine) =
        WaitingFile(WaitingPage.File(id, link, id, "", "", 2u, 1uL, "", "17", "https://example.com/$id"), workspace, opened)
    private fun person(name: String, noted: Boolean = true) = BackupOpener("person:$name", email = "$name@example.com", served = true, noted = noted)
    private fun why(taking: TakingIn) = taking.aside.value.associate { it.id to it.why }

    @Test
    fun somebodySheWasntToldOfStopsThemUntilSheSaysSo() = runBlocking {
        val drive = Drive(file("a"), file("b"))
        val taking = TakingIn()
        val eve = person("eve", noted = false)
        val mallory = person("mallory", noted = false)
        drive.openers = listOf(person("sam"), eve)
        taking.round(drive)
        assertTrue(drive.sent.isEmpty())
        assertEquals(mapOf("a" to Why.Seen(listOf(eve)), "b" to Why.Seen(listOf(eve))), why(taking))
        taking.agree(taking.aside.value)
        // Somebody else again by the time she said yes: that was no yes to them.
        drive.openers += mallory
        taking.round(drive)
        assertTrue(drive.sent.isEmpty())
        assertEquals(Why.Seen(listOf(mallory)), why(taking)["a"])
        taking.agree(taking.aside.value)
        taking.round(drive)
        val sent = drive.sent.single()
        assertEquals("b.pdf", sent.names.last())
        assertNotEquals("a.pdf", sent.names.first())
        assertEquals(listOf("person:sam", "person:eve", "person:mallory"), sent.audience)
        assertTrue(taking.aside.value.isEmpty() && taking.adding.value.isEmpty())
    }

    /*
     * She chose another folder, which can't be read, so they are still shown for the first one. Fails if her "Add here" there
     * leaves the other one chosen: they would go where she no longer sends them.
     */
    @Test
    fun addHereMeansTheFolderThatIsShown() = runBlocking {
        val drive = Drive(file("a"))
        val taking = TakingIn()
        drive.openers = listOf(person("eve", noted = false))
        taking.round(drive)
        drive.lost = setOf(other)
        taking.choose(taking.aside.value, FolderAt(mine, other))
        taking.round(drive)
        assertTrue(drive.sent.isEmpty())
        assertEquals(listOf(inbox), taking.aside.value.map { it.at.folderId })
        taking.agree(taking.aside.value)
        drive.lost = emptySet()
        drive.openers = listOf(person("sam"))
        taking.round(drive)
        assertEquals(listOf(inbox), drive.sent.map { it.into })
    }

    @Test
    fun aDamagedFileStaysOutAndOneThatCouldntBeReadWaitsUnsaid() = runBlocking {
        val drive = Drive(file("cut"), file("shut", WaitingFile.Opened.Damaged), file("key", WaitingFile.Opened.Link), file("new", WaitingFile.Opened.Later), file("later"), file("b", said(null)))
        val taking = TakingIn()
        drive.damaged = setOf("cut")
        drive.unread = setOf("later")
        taking.round(drive)
        assertEquals(listOf(listOf(TakingIn.NAMELESS)), drive.sent.map { it.names })
        assertEquals(mapOf("cut" to Why.Damaged, "shut" to Why.Damaged, "key" to Why.Unopened, "new" to Why.Later), why(taking))
        drive.unread = emptySet()
        taking.round(drive)
        assertEquals(listOf("later.pdf"), drive.sent.last().names)
    }

    @Test
    fun aFolderThatCantTakeThemIsSaidAndAnotherOneTakesThem() = runBlocking {
        for (frozen in listOf(true, false)) {
            val drive = Drive(file("a"))
            val taking = TakingIn()
            if (frozen) drive.frozen = setOf(inbox) else drive.shut = setOf(inbox)
            taking.round(drive)
            assertTrue(drive.sent.isEmpty())
            assertEquals(mapOf("a" to Why.Folder), why(taking))
            // A folder of another drive is none.
            taking.choose(taking.aside.value, FolderAt(family, other))
            taking.round(drive)
            assertTrue(drive.sent.isEmpty())
            taking.choose(taking.aside.value, FolderAt(mine, other))
            taking.round(drive)
            assertEquals(listOf(other), drive.sent.map { it.into })
            assertTrue(taking.aside.value.isEmpty())
        }
    }

    @Test
    fun refusedForTheMomentItWaitsUnsaidAndRefusedForGoodItIsSaid() = runBlocking {
        val drive = Drive(file("a"), file("b"), file("c"), file("d"))
        val taking = TakingIn()
        drive.answer = { mapOf("a" to TakenIn.Refused("rotating"), "b" to TakenIn.Refused("too-deep"), "c" to TakenIn.Refused("invalid"), "d" to TakenIn.Unsealed).getValue(it) }
        taking.round(drive)
        assertEquals(mapOf("b" to Why.Folder, "c" to Why.Damaged, "d" to Why.Folder), why(taking))
        drive.answer = { TakenIn.Done(added = false) }
        taking.round(drive)
        assertEquals(listOf("c"), drive.files.map { it.id })
        assertEquals(mapOf("c" to Why.Damaged), why(taking))
    }

    @Test
    fun aNameThatCantBeUsedIsSetAsideAndTheRestGoIn() = runBlocking {
        val drive = Drive(file("long", said("x".repeat(256))), file("b"))
        val taking = TakingIn()
        taking.round(drive)
        assertEquals(listOf(listOf("b.pdf")), drive.sent.map { it.names })
        assertEquals(mapOf("long" to Why.Folder), why(taking))
    }

    @Test
    fun aFamilyFolderLetGoOfTakesItsOwnAlongAndNoOthers() = runBlocking {
        val drive = Drive(file("a", workspace = family), file("b"))
        val taking = TakingIn()
        drive.frozen = setOf(inbox)
        taking.round(drive)
        assertEquals(2, taking.aside.value.size)
        taking.keepOnly { it != family }
        assertEquals(mapOf("b" to Why.Folder), why(taking))
    }

    @Test
    fun forAFolderInTheTrashNothingIsTriedAndAfterALockNothingIsSent() = runBlocking {
        val drive = Drive(file("a"))
        val taking = TakingIn()
        drive.trashed = listOf(inbox)
        taking.round(drive)
        assertTrue(drive.sent.isEmpty() && taking.aside.value.isEmpty())
        drive.trashed = emptyList()
        // Locked while the files are read.
        drive.meanwhile = { drive.here = false }
        taking.round(drive)
        assertTrue(drive.sent.isEmpty() && taking.aside.value.isEmpty())
    }

    @Test
    fun nothingGoesInOnceTheFolderCantBeChangedAndNothingIsAskedOfIt() = runBlocking {
        val drive = Drive(file("a"), file("shut", WaitingFile.Opened.Damaged))
        val taking = TakingIn()
        // It ends while the files are sealed.
        drive.sealing = { drive.open = false }
        taking.round(drive)
        assertTrue(drive.sent.isEmpty())
        assertEquals(mapOf("shut" to Why.Damaged), why(taking))
        taking.round(drive)
        assertTrue(taking.aside.value.isEmpty())
        drive.open = true
        drive.sealing = {}
        taking.round(drive)
        assertEquals(listOf(1), drive.sent.map { it.names.size })
    }

    @Test
    fun oneSentElsewhereWhileTheFirstFolderIsTriedAgainGoesThereAlone() = runBlocking {
        for (whileRead in listOf(true, false)) {
            val drive = Drive(file("c"), file("b"))
            val taking = TakingIn()
            drive.frozen = setOf(inbox)
            taking.round(drive)
            val c = taking.aside.value.first { it.id == "c" }
            // The folder takes them again by the time she has chosen.
            drive.frozen = emptySet()
            val choose = { taking.choose(listOf(c), FolderAt(mine, other)) }
            if (whileRead) drive.meanwhile = choose else drive.sealing = choose
            taking.round(drive)
            taking.round(drive)
            val into = drive.sent.flatMap { sent -> sent.names.map { it to sent.into } }
            assertEquals(setOf("c.pdf" to other, "b.pdf" to inbox), into.toSet())
            assertEquals(2, into.size)
        }
    }

    @Test
    fun theyAreAnsweredTogetherOnlyWhereTheVerySamePeopleWouldSeeThem() {
        val eve = person("eve", noted = false)
        val mallory = person("mallory", noted = false)
        fun aside(id: String, vararg by: BackupOpener) = AsideFile(file(id), FolderAt(mine, inbox), inbox, Why.Seen(by.toList()))
        val groups = AsideFile.groups(listOf(aside("a", eve), aside("b", eve, mallory), aside("c", mallory, eve)))
        assertEquals(listOf(listOf("a"), listOf("b", "c")), groups.map { group -> group.files.map { it.id } })
        assertEquals(2, groups.map { it.id }.toSet().size)
    }

    @Test
    fun deletingSeveralStopsWithTheSessionOrOnceTheirDriveCantBeChanged() = runBlocking {
        for (sessionEnds in listOf(true, false)) {
            val drive = Drive(file("a"), file("b"), file("c"))
            val taking = TakingIn()
            drive.frozen = setOf(inbox)
            taking.round(drive)
            var over = false
            val gone = ArrayList<String>()
            val run = suspend {
                taking.deleteEach(taking.aside.value, current = { !(over && sessionEnds) }, writable = { !(over && !sessionEnds) }) { one, check ->
                    // It ends while the second waits to be sent.
                    if (one.id == "b") over = true
                    check()
                    gone.add(one.id)
                }
            }
            if (sessionEnds) run() else { assertThrows(FamilyFailure::class.java) { runBlocking { run() } } }
            assertEquals(listOf("a"), gone)
            assertEquals(setOf("b", "c"), taking.aside.value.map { it.id }.toSet())
        }
    }
}
