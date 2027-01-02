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
