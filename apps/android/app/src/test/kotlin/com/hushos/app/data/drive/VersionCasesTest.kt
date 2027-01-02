package com.hushos.app.data.drive

import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.ui.drive.formatSpace
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.time.Instant

/*
 * What is said and reckoned of earlier versions, by the cases the web and the iPhone read too (the web's
 * lib/drive/version-cases.test.ts): a figure or a promise can't differ between two devices of one person.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class VersionCasesTest {
    private val cases = JSONObject(File("../../../e2e/fixtures/versions/cases.json").readText())

    private fun JSONObject.text(key: String): String? = if (isNull(key)) null else getString(key)

    @Test
    fun storageIsCountedAsOnTheOtherDevices() {
        val listed = cases.getJSONArray("storage").objects()
        assertTrue(listed.isNotEmpty())
        for (case in listed) {
            val name = case.getString("name")
            // What every answer has beside what the case is about.
            val sent = case.getJSONObject("account").put("quotaBytes", "100000").put("availableBytes", "1")
            sent.optJSONObject("own")?.put("freeBytes", "1")
            val account = StorageAllowance.from(sent)
            val drive = StorageBreakdown.from(case.getJSONObject("drive").put("trashItems", 1).put("supersededVersions", 1))
            assertEquals(name, case.getLong("used") to case.getLong("own"), account.used to account.own)
            val parts = drive.parts(account.own, account.versionsMakeRoom)
            assertEquals(name, StorageParts(case.getLong("files"), case.getLong("versions"), case.getLong("trash")), parts)
            assertEquals(name, case.getBoolean("any"), RemovalShown.of(drive, account.own, account.versionsMakeRoom) != null)
            assertEquals(name, case.text("upTo"), RemovalShown.of(drive, account.own, account.versionsMakeRoom)?.upTo)
            case.text("says")?.let { says -> assertEquals(name, says.replace("{size}", formatSpace(case.optLong("size"))), RemovalShown.of(drive, account.own, account.versionsMakeRoom)?.says) }
        }
    }

    private fun keep(text: String?): VersionKeep? = text?.let(VersionKeep::of)
    /* A time without a zone is this device's. */
    private fun here(text: String): Instant = java.time.LocalDateTime.parse(text).atZone(java.time.ZoneId.systemDefault()).toInstant()
    private fun JSONObject.time() = VersionTime.from(JSONObject(toString()).put("now", opt("now") ?: JSONObject.NULL).put("mayChoose", true).also { sent ->
        for (name in listOf("changesAt", "goesAt")) text(name)?.let { sent.put(name, here(it).toString()) }
    })

    @Test
    fun howLongTheyAreKeptIsSaidAsOnTheOtherDevices() {
        val now = here("2026-12-30T21:00")
        val kept = cases.getJSONArray("kept").objects()
        assertTrue(kept.isNotEmpty())
        for (case in kept) assertEquals("$case", case.text("says")?.replace("{day}", case.text("day")?.let { AddLinkWords.day(here(it), now) }.orEmpty()), case.getJSONObject("time").time().words(now))
        for (case in cases.getJSONArray("stays").objects()) {
            val stays = VersionStays(here(case.getString("until")), case.getBoolean("atLeast"))
            val at = here(case.getString("now"))
            assertEquals("$case", case.getString("details").replace("{day}", AddLinkWords.day(stays.until, at)) to case.text("row"), stays.words(at) to stays.goes(at))
        }
    }

    /* Whether a time deletes any is for what counts now to say, and the question says what the server counted. */
    @Test
    fun aShorterTimeIsAskedAboutAsOnTheOtherDevices() {
        val asks = cases.getJSONArray("asksFirst").objects()
        assertTrue(asks.isNotEmpty())
        for (case in asks) {
            val choice = VersionChoice.of("w", keep(case.getString("keep"))!!, VersionTime(keep(case.getString("chosen"))!!, keep(case.text("now")), mayChoose = true))
            // Picking what is chosen already changes nothing.
            if (case.getString("keep") != case.getString("chosen")) assertEquals("$case", case.getBoolean("asks"), choice!!.deletes)
        }
        for (case in cases.getJSONArray("shorter").objects()) {
            val goes = case.optJSONObject("goes")?.let { VersionsGone(it.getInt("versions"), it.getLong("bytes")) }
            val choice = VersionChoice.of("w", keep(case.getString("keep"))!!, VersionTime(VersionKeep.DECADE, VersionKeep.DECADE, mayChoose = true))!!
            assertEquals("$case", case.getString("says").replace("{size}", formatSpace(goes?.bytes ?: 0)), choice.question(goes))
        }
    }

    /* Two questions and a change overlap. Fails if an answer from before counts over a later one, a late refusal too, or if the change's own doesn't. */
    @Test
    fun anOlderAnswerAboutTheTimeNeverCounts() {
        val (year, decade) = VersionTime(VersionKeep.YEAR, VersionKeep.YEAR) to VersionTime(VersionKeep.DECADE, VersionKeep.DECADE)
        val both = VersionTimes().asked("W", 1).asked("w", 2).answered("w", 2, decade)
        assertEquals(decade, both.answered("w", 1, year).gone("w", 1)["w"]?.time)
        val changing = both.asked("w", 3).changing("w", 4)
        assertEquals("nothing is asked meanwhile", 4, changing.asked("w", 5)["w"]?.last)
        assertEquals(decade, changing.answered("w", 3, year)["w"]?.time)
        assertEquals(year to false, changing.answered("w", 4, year)["w"]!!.let { it.time to it.changing })
        assertEquals("one without an answer leaves what was read", decade to true, both.asked("w", 3).answered("w", 3, null)["w"]!!.let { it.time to it.failed })
        assertEquals(null, both.without(listOf("W"))["w"])
    }

    /* Which answers mean that the server makes room, and how long it is left alone then. */
    @Test
    fun theWaitForRoomIsAsLongAsOnTheOtherDevices() {
        val listed = cases.getJSONArray("makingRoom").objects()
        assertTrue(listed.isNotEmpty())
        for (case in listed) {
            val wait = com.hushos.app.data.transfers.MakingRoom.of(ApiError(case.getInt("status"), "Not now.", "unavailable", case.getJSONObject("data")))
            assertEquals("$case", if (case.isNull("waitsMs")) null else case.getLong("waitsMs"), wait?.waitMs)
            assertTrue("it is an answer", wait?.silent != true)
        }
    }
}
