package com.hushos.app.data.drive

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/*
 * Ids of rows the server sends name folders on disk (kept files, opened copies, the Files app's reads), a version's before
 * its envelope was opened. One that is a path is refused as the row is read: without that, a version named
 * "../../../shared_prefs" makes a preview return, or a kept file's clean-up delete, whatever is there.
 */
class RowIdsTest {
    private val id = "600e9d40-c3b4-49bd-8e63-9bd7b3f63dbc"

    private fun version(id: String) = JSONObject().put("id", id).put("objectId", this.id).put("contentKeyEnvelope", "").put("status", "ready")
        .put("contentSuite", 3).put("chunkCount", 1).put("contentNonce", "").put("plaintextSize", JSONObject.NULL)

    private fun node(id: String = this.id, workspaceId: String = this.id, version: String = this.id) = JSONObject().put("id", id).put("workspaceId", workspaceId)
        .put("parentId", JSONObject.NULL).put("kind", "file").put("keyEpoch", 1).put("parentKeyEpoch", 1).put("keyEnvelope", "").put("metadataVersion", 1)
        .put("metadataEnvelope", "").put("currentVersion", version(version)).put("trashedAt", JSONObject.NULL).put("changeSeq", 1)

    @Test
    fun anIdThatIsAPathIsRefused() {
        for (bad in listOf("../../../shared_prefs", "..", ".", "", "a/b", "/data", "a\u0000b", "x".repeat(65))) {
            assertThrows(bad, ApiError::class.java) { NodeView.from(node(id = bad)) }
            assertThrows(bad, ApiError::class.java) { NodeView.from(node(workspaceId = bad)) }
            assertThrows(bad, ApiError::class.java) { NodeView.from(node(version = bad)) }
        }
        assertEquals(id, NodeView.from(node()).currentVersion?.id)
    }
}
