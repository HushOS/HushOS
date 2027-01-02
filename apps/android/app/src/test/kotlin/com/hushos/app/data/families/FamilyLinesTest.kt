package com.hushos.app.data.families

import com.hushos.app.data.trust.writerName
import com.hushos.core.GroupVerdict
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/* The words of a family folder item's mark and Info, over verdicts as the core returns them: who they name, and how. */
class FamilyLinesTest {
    private val group = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
    private val me = "00000001-abcd-4abc-8abc-abcdefabcdef"
    private val maya = "00000002-abcd-4abc-8abc-abcdefabcdef"
    private val sam = "00000003-abcd-4abc-8abc-abcdefabcdef"

    /* A member's name is whatever they called themselves: one short line wherever it is said, and their address whole. */
    @Test
    fun aMembersNameIsOneShortLineInWhatIsSaidOfThem() {
        val address = "a".repeat(80) + "@example.com"
        val names = FamilyNames(me, emptyMap(), emptyMap(), "Lindqvist family", mapOf(
            sam to FamilyNames.Member("Sam\n\n\u202E" + "x".repeat(200), "sam@example.com"),
            maya to FamilyNames.Member("\u202E\n", address),
        ))
        val shown = "Sam " + "x".repeat(59) + "…"
        fun verdict(kind: GroupVerdict, signer: String) = FamilyLines.verdict(listOf(FamilyJudged(FamilyRecordKind.METADATA, kind, null, signer, null)), names, group)
        fun said(who: String) = verdict(GroupVerdict.SEEN, who).seen!!.let { writerName(it.name, it.email) }
        assertEquals("$shown (sam@example.com)", said(sam))
        val left = verdict(GroupVerdict.FORMER_MEMBER, sam).mark!!.lines.joinToString(" ")
        assertTrue(left, left.contains("$shown (sam@example.com)"))
        assertEquals(address, said(maya))
    }

    /* One this app is too old to read, and one by somebody whose account and keys are gone: neither is said of anyone. */
    @Test
    fun whatCantBeToldNamesNobody() {
        val names = FamilyNames(me, emptyMap(), emptyMap(), "Lindqvist family", mapOf(sam to FamilyNames.Member("Sam Lindqvist", "sam@example.com")))
        fun verdict(vararg records: FamilyJudged) = FamilyLines.verdict(records.toList(), names, group)
        val note = RekeyNote(maya, sam, GroupVerdict.BAD_SIGNATURE, false)
        val newer = verdict(FamilyJudged(FamilyRecordKind.METADATA, GroupVerdict.NEWER_APP, null, sam, note), FamilyJudged(FamilyRecordKind.VERSION, GroupVerdict.NEWER_APP, null, maya, null))
        assertEquals(FamilyMark("Couldn’t check", listOf("Update HushOS to see who changed this."), danger = false, retry = false, check = null), newer.mark)
        assertEquals("Not checked", newer.changedBy?.second)
        val gone = verdict(FamilyJudged(FamilyRecordKind.METADATA, GroupVerdict.UNTOLD, null, sam, null))
        assertEquals(FamilyMark("Unverified", listOf("HushOS can’t confirm who wrote this."), danger = false, retry = false, check = null), gone.mark)
        assertEquals("Unknown", gone.changedBy?.second)
    }
}
