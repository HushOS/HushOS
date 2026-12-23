package com.hushos.app.data.families

import com.hushos.core.KeptArea
import com.hushos.core.StoredFamily
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

/* The stored state of a family (FamilyRecords.changeState, iOS's FamilyStatesTests). What a state means is the core's, and tested there. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyStatesTest {
    @get:Rule val noBackup = TemporaryFolder()
    private val user = "0a0a0a0a-0000-4000-8000-000000000001"
    private val group = "0b0b0b0b-0000-4000-8000-000000000002"
    private val row = StoredFamily("sealed", listOf("photos", "files"), listOf(KeptArea("files", 7uL, "key")))
    private val closed = StoredFamily(null, listOf("photos", "files"), emptyList())
    private lateinit var folder: File
    private lateinit var records: FamilyRecords
    private val file get() = File(folder, "${user}_$group.state")

    @Before
    fun open() {
        folder = File(noBackup.root, FamilyRecords.FOLDER)
        records = FamilyRecords(folder)
    }

    @Test
    fun aRowIsThereForTheNextLaunchWithItsFamilyListed() {
        assertNull(records.state(user, group))
        records.changeState(user, group) { row }
        val next = FamilyRecords(folder)
        assertEquals(row, next.state(user, group))
        // No member list record beside it: a family whose cleanup was interrupted is still found, and isn't one that opens.
        assertEquals(listOf(group), next.stateGroups(user.uppercase()))
        assertEquals(emptyList<String>(), next.groups(user))
        // Closed on a locked phone: no state in it, the folders still named.
        next.changeState(user, group) { closed }
        assertEquals(closed, next.state(user, group))
        next.deleteState(user, group)
        assertEquals(emptyList<String>(), next.stateGroups(user))
        next.deleteState(user, group)
    }

    /* A record deleted with its family leaves the state: it says the cleanup isn't done. */
    @Test
    fun deletingTheRecordLeavesTheState() {
        records.changeState(user, group) { row }
        records.delete(user, group)
        assertEquals(row, records.state(user, group))
    }

    @Test
    fun aRowThatCantBeReadIsNoAnswerAndADamagedOneShowsNothing() {
        records.changeState(user, group) { row }
        file.writeText("{\"envelope\":\"sealed\"")
        assertEquals(StoredFamily(null, emptyList(), emptyList()), records.state(user, group))
        file.writeText("{\"envelope\":\"sealed\",\"folders\":[],\"keys\":[{\"workspaceId\":\"a\",\"keyVersion\":-1,\"envelope\":\"key\"}]}")
        assertEquals(StoredFamily(null, emptyList(), emptyList()), records.state(user, group))
        file.delete()
        file.mkdirs()
        assertThrows(FamilyRecords.Unsaved::class.java) { records.state(user, group) }
        assertThrows(FamilyRecords.Unsaved::class.java) { records.changeState(user, group) { throw AssertionError("changed unread") } }
    }

    @Test
    fun aChangeThatIsRefusedOrNotWrittenIsHeardAndLeavesTheRow() {
        records.changeState(user, group) { row }
        assertThrows(IllegalStateException::class.java) { records.changeState(user, group) { error("refused") } }
        assertEquals(row, records.changeState(user, group) { null })
        folder.setWritable(false)
        try {
            assertThrows(FamilyRecords.Unsaved::class.java) { records.changeState(user, group) { closed } }
            assertThrows(FamilyRecords.Unsaved::class.java) { records.deleteState(user, group) }
            assertEquals(row, records.state(user, group))
        } finally {
            folder.setWritable(true)
        }
    }

    /* A sync resumed after its vault closed, or after a wipe: the folder is the next session's by then. */
    @Test
    fun anEndedSessionWritesAndDeletesNothing() {
        var open = true
        val old = records.whileOpen { open }
        old.changeState(user, group) { row }
        open = false
        assertThrows(FamilyRecords.Unsaved::class.java) { old.changeState(user, group) { closed } }
        assertThrows(FamilyRecords.Unsaved::class.java) { old.deleteState(user, group) }
        assertEquals(row, records.state(user, group))
        // The wipe takes the row, and a store from before it puts none back.
        FamilyRecords.deleteAll(noBackup.root)
        assertNull(records.state(user, group))
        assertThrows(FamilyRecords.Unsaved::class.java) { records.changeState(user, group) { row } }
        assertNull(FamilyRecords(folder).state(user, group))
    }

    /* A leave beside a check: none of the changes is lost. */
    @Test
    fun changesAtOnceAreAllKept() {
        val threads = (0 until 40).map { at ->
            Thread { FamilyRecords(folder).changeState(user, group) { StoredFamily(null, it?.folders.orEmpty() + "$at", emptyList()) } }
        }
        threads.forEach(Thread::start)
        threads.forEach(Thread::join)
        assertEquals((0 until 40).map { "$it" }.toSet(), records.state(user, group)!!.folders.toSet())
    }
}
