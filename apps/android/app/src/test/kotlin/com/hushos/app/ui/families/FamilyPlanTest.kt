package com.hushos.app.ui.families

import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.account.StoragePool
import com.hushos.app.data.families.FamilyPlan
import com.hushos.app.data.families.GroupDetail
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

/*
 * The family's plan on the phone, read only (iOS 7 and Android 7): the plan, the pool and who pays as the server says
 * them, and no way from any family or account screen to where plans are bought or changed (Google Play's payments
 * policy; Apple's 3.1.3(f) on iOS).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyPlanTest {
    private val gib = 1_073_741_824L
    private val group = "8f0c2a4e-1b3d-4c5e-9f60-718293a4b5c6"
    private val sam = GroupDetail.Member("b7a3c9e0-0000-4000-8000-000000000001", "Sam Lindqvist", "sam@example.org", "active", listOf("billing", "members"))
    private val maya = GroupDetail.Member("b7a3c9e0-0000-4000-8000-000000000002", "Maya Lindqvist", "maya@example.org", "active", emptyList())

    private fun lines(json: String, me: String = maya.userId, roles: List<String> = listOf(sam, maya).first { it.userId == me }.roles, seats: GroupDetail.Seats? = null, allowance: StorageAllowance? = null) =
        FamilyPlanLines.of(FamilyPlan.from(JSONObject(json))!!, group, me, roles, listOf(sam, maya), seats, allowance)

    /*
     * A member's glance: their own files and the family folders, the plan's tier with the pool's size, the family's places,
     * the one line, and never what somebody else stores or who pays (the server sends neither). Fails if the glance names
     * anybody, or keeps "(yearly)" in the plan's name.
     */
    @Test
    fun aMemberSeesTheirOwnFilesAndNobodyElses() {
        val shown = lines("""{"enabled":true,"view":"member","hasPlan":true,"planName":"Family Plus (yearly)","lapsedPlan":null,
            "storage":{"usedBytes":"${214 * gib}","quotaBytes":"${800 * gib}"},
            "usage":{"ownBytes":"${41 * gib}","foldersBytes":"${96 * gib}"}}""", seats = GroupDetail.Seats(2, 4))!!
        assertEquals(FamilyPlanLines.Pool(586 * gib, 214 * gib, 800 * gib), shown.pool)
        assertEquals(listOf("Your files" to "41 GB", "Family folders" to "96 GB"), shown.storage)
        assertEquals(listOf("Plan" to "Family Plus, 800 GB", "Places" to "2 of 4 taken"), shown.plan)
        assertEquals("Billing is managed on the web.", shown.note)
    }

    /*
     * A manager's: each person as the server lists them, "You" for this account, its zeroes as "Under 1 GB" and "None". A
     * figure it left out says nothing, never 0. Fails if a missing figure reads as an empty one, or a person is misnamed.
     */
    @Test
    fun aManagerSeesEachPersonAsSentAndNothingForWhatWasNotSent() {
        fun usage(sent: String) = """{"enabled":true,"view":"manage","subscription":{"productName":"Family Plus (monthly)"},"payer":null,
            "seats":{"used":3,"limit":4},"storage":{"usedBytes":"0","quotaBytes":"${800 * gib}"}$sent}"""
        val people = """[{"userId":"${maya.userId}","ownBytesRounded":"${77 * gib}"},{"userId":"${sam.userId.uppercase()}","ownBytesRounded":"0"},
            {"userId":"gone","ownBytesRounded":"$gib"},{"userId":"no-figure"}]"""
        val all = lines(usage(""","usage":{"ownBytes":"5","foldersBytes":"0","members":$people}"""), sam.userId, seats = GroupDetail.Seats(1, 1))!!
        assertEquals(listOf("Maya Lindqvist" to "77 GB", "You" to "Under 1 GB", "Someone in the family" to "1 GB", "Family folders" to "None"), all.storage)
        assertEquals("the summary's own places come first", listOf("Plan" to "Family Plus, 800 GB", "Places" to "3 of 4 taken"), all.plan)
        assertEquals(emptyList<Any>(), lines(usage(""))!!.storage)
        assertEquals(emptyList<Any>(), lines(usage(""","usage":{"ownBytes":null}"""))!!.storage)
        assertEquals(listOf("Your files" to "1 GB"), lines(usage(""","usage":{"ownBytes":"$gib"}"""))!!.storage)
    }

    /*
     * Each person's use, and who pays, go with the role that may see them, whatever the last answer carried: for one without
     * `members` or `billing` the page is a member's again, their own files only. A role either list has lost counts as lost.
     * Fails if somebody else's use stays on the screen of a person who no longer manages the family.
     */
    @Test
    fun othersUseGoesWithTheRole() {
        val last = """{"enabled":true,"view":"manage","subscription":{"productName":"Family"},"payer":{"userId":"${maya.userId}","you":false},
            "storage":{"usedBytes":"${9 * gib}","quotaBytes":"${800 * gib}"},"usage":{"ownBytes":"${2 * gib}","foldersBytes":"0",
            "members":[{"userId":"${maya.userId}","ownBytesRounded":"${7 * gib}"}]}}"""
        val everyone = listOf("Maya Lindqvist" to "7 GB", "Family folders" to "None")
        val own = listOf("Your files" to "2 GB", "Family folders" to "None")
        assertEquals(everyone, lines(last, sam.userId)!!.storage)
        assertEquals(everyone, lines(last, sam.userId, listOf("members"))!!.storage)
        // The family's list says it is gone while the member list, read earlier, still has it.
        val gone = lines(last, sam.userId, emptyList())!!
        assertEquals(own, gone.storage)
        assertNull(gone.plan.toMap()["Paid by"])
        // And the other way round: Maya holds nothing in the member list.
        assertEquals(own, lines(last, maya.userId, listOf("billing", "members"))!!.storage)
    }

    /*
     * What is free is this account's own figure while its files draw from this family's pool: uploads in flight come off it,
     * and the family's `usedBytes` leaves them out. Another family's figure is never used. Fails if the page promises space
     * an upload would be refused, or another pool's.
     */
    @Test
    fun freeSpaceIsWhatAnUploadCanTake() {
        fun json(used: Long, quota: Long) = """{"enabled":true,"view":"member","hasPlan":true,"planName":"Family Plus","storage":{"usedBytes":"${used * gib}","quotaBytes":"${quota * gib}"}}"""
        fun own(pool: String, free: Long) = StorageAllowance(800 * gib, 214 * gib, free * gib, StoragePool(pool, "Lindqvist family"))
        assertEquals(580 * gib, lines(json(214, 800), allowance = own(group.uppercase(), 580))!!.pool!!.free)
        assertEquals(586 * gib, lines(json(214, 800), allowance = own("another", 3))!!.pool!!.free)
        assertEquals("a family over its storage showed less than nothing", 0L, lines(json(3, 2))!!.pool!!.free)
        // Earlier versions are no part of what the plan has to hold, wherever the server tells them apart.
        val apart = json(214, 800).replace("\"quotaBytes\"", "\"filesBytes\":\"${200 * gib}\",\"quotaBytes\"")
        assertEquals(FamilyPlanLines.Pool(600 * gib, 200 * gib, 800 * gib), lines(apart)!!.pool)
        // No used figure (left out, or none a phone can read): no meter and nothing free, and what else was sent is still said.
        for (used in listOf("", """"usedBytes":"-1",""", """"usedBytes":"lots",""")) {
            val unsaid = lines("""{"enabled":true,"view":"member","hasPlan":true,"planName":"Family","storage":{$used"quotaBytes":"${800 * gib}"},"usage":{"ownBytes":"$gib"}}""", allowance = own(group, 800))!!
            assertNull(unsaid.pool)
            assertEquals(listOf("Your files" to "1 GB"), unsaid.storage)
            assertEquals(listOf("Plan" to "Family, 800 GB"), unsaid.plan)
        }
    }

    /*
     * Who pays, as the server's `payer` names them and route 3 knows them: "You" for the payer. Fails if the phone names a
     * payer from anything else (a role), or somebody route 3 doesn't list.
     */
    @Test
    fun whoPaysIsOnlyWhomTheServerNames() {
        fun paidBy(payer: String) = lines("""{"enabled":true,"view":"manage","subscription":{"productName":"Family (monthly)"},
            "storage":{"usedBytes":"0","quotaBytes":"${1024 * gib}"},"payer":$payer}""", sam.userId)!!.plan.toMap()["Paid by"]
        assertEquals("Sam Lindqvist (sam@example.org)", paidBy("""{"userId":"${sam.userId.uppercase()}","you":false}"""))
        assertEquals("You", paidBy("""{"userId":"x","you":true}"""))
        assertNull(paidBy("""{"userId":"someone-else","you":false}"""))
        assertNull(paidBy("null"))
    }

    /*
     * No live plan: a lapsed one with what happened to it, and no places; a pool emptied (quota 0) shows none; a plan that ended
     * or was never live is nothing to show, so the page has no such part. Billing off, or an answer this build can't read,
     * is no plan at all. Fails if any of these reads as a live plan.
     */
    @Test
    fun withoutALivePlanNoneIsClaimed() {
        val failed = lines("""{"enabled":true,"view":"member","hasPlan":false,"planName":null,"storage":{"usedBytes":"$gib","quotaBytes":"0"},"usage":{"ownBytes":"$gib"},
            "lapsedPlan":{"productName":"Family Pro (monthly)","standing":"payment-failed","youPay":true}}""", seats = GroupDetail.Seats(2, 1))!!
        assertNull(failed.pool)
        assertEquals(emptyList<Any>(), failed.storage)
        assertEquals(listOf("Plan" to "Family Pro", "Payment" to "Didn’t go through", "Paid by" to "You"), failed.plan)
        assertEquals(listOf("Plan" to "Family, paused"),
            lines("""{"enabled":true,"view":"manage","subscription":null,"lastPlan":{"productName":"Family","endedAt":"2026-10-01T00:00:00Z"},
                "lapsedPlan":{"productName":"Family","standing":"paused","ids":["s"]},"payer":null,"storage":null,"seats":{"used":1,"limit":1}}""")!!.plan)
        assertNull(lines("""{"enabled":true,"view":"member","hasPlan":false,"planName":"Family Pro","storage":null}"""))
        assertNull(lines("""{"enabled":true,"view":"manage","subscription":null,"lastPlan":{"productName":"Family"},"storage":null}"""))
        assertNull(FamilyPlan.from(JSONObject("""{"enabled":false,"view":"member","hasPlan":false}""")))
        assertNull(FamilyPlan.from(JSONObject("""{"enabled":true,"view":"owner"}""")))
    }

    /*
     * The part is there until the server says there is nothing to show: while it is read, and saying so when it couldn't be;
     * figures already shown stay through a later read that failed, and billing turned off takes them away. What is free goes with
     * the plan it was read beside, never on to a later one. Fails if the part comes and goes with the connection, or an old
     * plan, or its free space, outlives the answer after it.
     */
    @Test
    fun thePartGoesOnlyWhenTheServerSaysThereIsNothing() {
        val free = StorageAllowance(1L shl 40, 0L, 1L shl 40)
        val shown = FamilyPlan.Read(FamilyPlan("Family Pro", null, 0, 1L shl 40, null), free)
        val next = FamilyPlan("Family Max", null, 0, 1L shl 42, null)
        val some = FamilyPlanLines(null, emptyList(), emptyList(), "")
        fun state(read: FamilyPlan.Read?) = FamilyPlanShown.of(read) { if (it.plan != null) some else null }
        val failed = Result.failure<FamilyPlan.Read>(java.io.IOException("no answer"))
        assertEquals(FamilyPlanShown.Reading, state(null))
        assertEquals(FamilyPlanShown.Failed, state(FamilyPlan.after(null, failed)))
        assertEquals(FamilyPlanShown.Lines(some), state(FamilyPlan.after(FamilyPlan.after(null, failed), Result.success(shown))))
        assertEquals(FamilyPlanShown.Lines(some), state(FamilyPlan.after(shown, failed)))
        assertEquals(FamilyPlanShown.Nothing, state(FamilyPlan.after(shown, Result.success(FamilyPlan.Read(null, null)))))
        assertEquals(FamilyPlan.Read(next, null), FamilyPlan.after(shown, Result.success(FamilyPlan.Read(next, null))))
        assertEquals(shown, FamilyPlan.after(shown, failed))
    }

    /*
     * No family or account screen holds a way to a billing page: no link, no URL handler, no web address, no checkout,
     * portal or pricing route, and no "upgrade" wording, in any of their sources. Fails as soon as one is added.
     */
    @Test
    fun noFamilyOrAccountScreenLinksToBilling() {
        val screens = listOf("families/Families.kt", "families/FamilyPlan.kt", "families/FamilySharing.kt", "families/FamilyJoin.kt", "families/FamilyCheck.kt", "families/FamiliesModel.kt", "account/AccountScreen.kt", "account/SettingsPages.kt")
            .map { File("src/main/kotlin/com/hushos/app/ui", it) }
        val ways = listOf(
            Regex("""LocalUriHandler|openUri|ACTION_VIEW|CustomTabs|LinkAnnotation|Uri\.parse|toUri\("""),
            Regex("""https?://"""),
            Regex("""/(billing|pricing|checkout|portal|plans)\b"""),
            Regex("""\b(upgrade|checkout|polar|portal|subscribe|buy)\b""", RegexOption.IGNORE_CASE),
        )
        val found = screens.flatMap { file ->
            assert(file.exists()) { "missing $file" }
            file.readLines().withIndex().filter { (_, line) -> ways.any { it.containsMatchIn(code(line)) } }.map { (i, line) -> "${file.name}:${i + 1}: ${line.trim()}" }
        }
        assertEquals("ways to a billing page", emptyList<String>(), found)
    }

    /* A line without its comment: what the screen does, not what a comment says about policy. */
    private fun code(line: String): String {
        val trimmed = line.trim()
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return ""
        return line.substringBefore(" // ")
    }
}
