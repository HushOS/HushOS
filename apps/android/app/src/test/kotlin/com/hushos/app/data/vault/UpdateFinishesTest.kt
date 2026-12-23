package com.hushos.app.data.vault

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File

/* When only an update finishes a key change: the cases the web and the iPhone run too. */
@RunWith(RobolectricTestRunner::class)
class UpdateFinishesTest {
    @Test
    fun theSharedCases() {
        val cases = JSONObject(File("../../../crates/hushos-core/fixtures/update-finishes-cases.json").readText()).getJSONArray("cases")
        for (case in (0 until cases.length()).map(cases::getJSONObject)) {
            val left = case.getJSONArray("left").let { all -> (0 until all.length()).map(all::getJSONObject) }
                .map { LeftItem(it.getString("id"), if (it.isNull("parentId")) null else it.getString("parentId"), it.getInt("changeSeq")) }
            val unsupported = case.getJSONObject("unsupported").let { at -> at.keys().asSequence().associateWith(at::getInt) }
            assertEquals(case.getString("name"), case.getBoolean("update"), updateFinishes(left, unsupported))
        }
    }
}
