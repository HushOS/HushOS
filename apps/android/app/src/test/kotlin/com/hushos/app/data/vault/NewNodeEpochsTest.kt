package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/*
 * Where a new node's key epoch comes from (Vault.newEpoch), through the real vault against FakeDrive: in this account's own
 * drive from no request at all; in a family folder from the server, asked just before each node is made.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NewNodeEpochsTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "new-node-epochs-test")
        freshMirror()
    }

    @After
    fun close() {
        server.close()
    }

    private fun epochAsks(since: Int) = server.requests.drop(since).filter { it.startsWith("POST") && it.endsWith("/epochs") }

    /*
     * A new folder and a new file in this account's drive cost no epoch request: each is made at 1, as the server would have
     * answered, and another device opens both from what the server holds. Fails if either asks the server for its epoch, or
     * if what is sealed at 1 doesn't open under the context the server stores.
     */
    @Test
    fun aPersonalCreateAndUploadSendNoEpochRequest() {
        val vault = Vault.fromShared(app)!!
        vault.listChildren(server.root)
        val sent = server.requests.size
        val made = vault.createFolder(server.root, "New")
        val source = File(app.cacheDir, "epochs-${System.nanoTime()}.txt").apply { writeText("hello") }
        val file = vault.upload(source, "Notes.txt", "text/plain", made.id, null)
        assertEquals(emptyList<String>(), epochAsks(sent))
        assertEquals(Vault.OWN_DRIVE_EPOCH.toLong(), server.node(made.id).keyEpoch)
        assertEquals(Vault.OWN_DRIVE_EPOCH.toLong(), server.node(file.id).keyEpoch)

        val other = Vault(app, vault.api)
        assertEquals(listOf("New"), other.listChildren(server.root).filter { it.id == made.id }.map { it.name })
        val listed = other.listChildren(made.id).single()
        val out = File(app.cacheDir, "read-${System.nanoTime()}/Notes.txt")
        other.download(listed.id, out)
        assertEquals("hello", out.readText())
    }

    /*
     * In a family folder every new folder and file still asks the server for its epoch, just before it is made, and is made
     * at the epoch answered: nothing is held ahead that a key change begun elsewhere could overtake. Fails if a family node
     * skips the request, or takes an epoch from anything but its own request's answer.
     */
    @Test
    fun aFamilyCreateAndUploadStillAllocateTheirEpoch() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        val vault = phone.vault
        vault.listChildren(family.rootId, family.workspaceId)
        val answered = ArrayList<Long>()
        val inner = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            inner?.invoke(method, segments, query, body) ?: run {
                // The epoch each request is answered with, recorded as the server hands it out (a counter well past 1).
                if (method == "POST" && segments.lastOrNull() == "epochs") 200 to org.json.JSONObject().put("from", (500L + answered.size).also { answered.add(it) })
                else null
            }
        }
        val sent = server.requests.size
        val made = (1..3).map { vault.createFolder(family.rootId, "Folder $it") }
        assertEquals(3, epochAsks(sent).size)
        val source = File(app.cacheDir, "family-epochs-${System.nanoTime()}.txt").apply { writeText("hello") }
        val file = vault.upload(source, "Notes.txt", "text/plain", made.first().id, null)
        assertEquals(4, epochAsks(sent).size)
        assertEquals(answered, (made.map { it.id } + file.id).map { server.node(it).keyEpoch })
    }
}
