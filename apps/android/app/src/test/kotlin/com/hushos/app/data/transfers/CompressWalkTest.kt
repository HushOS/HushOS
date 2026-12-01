package com.hushos.app.data.transfers

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.core.deviceRemember
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * Compress's walk against a real Vault over FakeDrive: every item the server lists now (never the catalogue), a row that
 * doesn't open refusing the run rather than being left out, a row the listing files under another folder or drive refused
 * rather than archived, a file whose bytes the store lost refused by its name, one trust snapshot for the walk rather than
 * a settings read per item, and a closed sheet stopping the walk between listings and between pages of one.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CompressWalkTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()

    private fun vaultOver(server: FakeDrive): Vault {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("compress-walk-${UUID.randomUUID()}", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        return Vault(context, DriveApi(Shared.session(context)!!))
    }

    @Test fun theSettingsAreReadAsOftenForThirtyFilesAsForOne() = runBlocking {
        FakeDrive().use { server ->
            val oneId = server.folder(server.root, "One")
            server.file(oneId, "only.txt", "only".toByteArray())
            val manyId = server.folder(server.root, "Many")
            repeat(30) { server.file(manyId, "f$it.txt", "file $it".toByteArray()) }
            val vault = vaultOver(server)
            val listed = vault.listChildren(server.root)
            val reads = { selected: String ->
                server.clients.clear()
                val walked = runBlocking { Compress.walk(vault, listOf(listed.single { it.id == selected })) }
                walked.plan.files to server.clients.count { (route, _) -> route.startsWith("GET") && route.contains("auth/settings") }
            }
            // A first walk warms what every later one finds cached (the identity, the contacts).
            reads(oneId)
            val (oneFiles, oneReads) = reads(oneId)
            val (manyFiles, manyReads) = reads(manyId)
            assertEquals(1u, oneFiles)
            assertEquals(30u, manyFiles)
            // One trust snapshot for the walk: never a settings read per item.
            assertEquals(oneReads, manyReads)
        }
    }

    @Test fun aRowThatDoesNotOpenRefusesTheRunRatherThanBeingLeftOut() = runBlocking {
        FakeDrive().use { server ->
            val tripId = server.folder(server.root, "Trip")
            server.file(tripId, "a.txt", "a".toByteArray())
            val later = server.file(tripId, "later.txt", "b".toByteArray())
            server.node(later).envelopeSuite = 99
            val vault = vaultOver(server)
            val trip = vault.listChildren(server.root).single { it.id == tripId }
            try {
                Compress.walk(vault, listOf(trip))
                fail("a zip was planned without a file the folder holds")
            } catch (refused: CompressRefused) {
                assertEquals("An item in “Trip” can’t be read here, so it can’t go into a zip.", refused.message)
            }
        }
    }

    @Test fun aClosedSheetStopsTheWalkBetweenListings() = runBlocking {
        FakeDrive().use { server ->
            val topId = server.folder(server.root, "Top")
            val subs = (0 until 5).map { server.folder(topId, "sub$it") }
            for (sub in subs) server.folder(sub, "deeper")
            val vault = vaultOver(server)
            val top = vault.listChildren(server.root).single { it.id == topId }
            var listings = 0
            val job = Job()
            server.beforeAnswer = { method, path ->
                if (method == "GET" && path.contains("/children")) {
                    listings++
                    // The sheet closes as the first listing is answered.
                    if (listings == 1) job.cancel()
                }
            }
            try {
                withContext(job) { Compress.walk(vault, listOf(top)) }
                fail("the walk went on after its sheet closed")
            } catch (_: CancellationException) {
            }
            assertEquals(1, listings)
        }
    }

    /* Trip's listing as the test serves it: pages of `rows`, every page asked for counted. */
    private fun serveTrip(server: FakeDrive, tripId: String, last: Int = 1, rows: (Int) -> List<JSONObject>): () -> Int {
        var pages = 0
        server.extraRoutes = { method, segments, query, _ ->
            if (method == "GET" && segments == listOf("drive", "nodes", tripId, "children")) {
                pages++
                val page = query["after"]?.toInt() ?: 1
                200 to JSONObject().put("folder", server.node(tripId).json()).put("ancestors", JSONArray())
                    .put("children", JSONArray(rows(page))).put("nextCursor", if (page < last) "${page + 1}" else JSONObject.NULL)
            } else null
        }
        return { pages }
    }

    private suspend fun refusal(vault: Vault, trip: com.hushos.app.data.vault.Opened): String? = try {
        Compress.walk(vault, listOf(trip))
        null
    } catch (refused: CompressRefused) {
        refused.message
    }

    @Test fun aRowOfAnotherFolderOrDriveListedInThisOneIsRefusedNotArchived() = runBlocking {
        FakeDrive().use { server ->
            val tripId = server.folder(server.root, "Trip")
            val a = server.file(tripId, "a.txt", "a".toByteArray())
            val otherId = server.folder(server.root, "Payroll")
            val secret = server.file(otherId, "salaries.csv", "secret".toByteArray())
            val vault = vaultOver(server)
            val trip = vault.listChildren(server.root).single { it.id == tripId }
            // Payroll's file opens on this phone: its folder's key is held.
            vault.listChildren(otherId)
            // A listing of Trip that slips it in, as Payroll's.
            serveTrip(server, tripId) { listOf(server.node(a).json(), server.node(secret).json()) }
            assertEquals(Compress.LISTING_MISMATCH, refusal(vault, trip))
            // Or as another drive's row under Trip.
            serveTrip(server, tripId) { listOf(server.node(a).json(), server.node(secret).json().put("parentId", tripId).put("workspaceId", "another-ws")) }
            assertEquals(Compress.LISTING_MISMATCH, refusal(vault, trip))
            // Trip's own listing walks.
            server.extraRoutes = null
            assertEquals(listOf("Trip", "Trip/a.txt"), Compress.walk(vault, listOf(trip)).plan.entries.map { it.path })
        }
    }

    @Test fun aFileWhoseBytesTheStoreLostIsRefusedByItsName() = runBlocking {
        FakeDrive().use { server ->
            val tripId = server.folder(server.root, "Trip")
            val a = server.file(tripId, "a.txt", "a".toByteArray())
            val vault = vaultOver(server)
            val trip = vault.listChildren(server.root).single { it.id == tripId }
            serveTrip(server, tripId) {
                val row = server.node(a).json()
                listOf(row.put("currentVersion", row.getJSONObject("currentVersion").put("objectStatus", "missing")))
            }
            assertEquals(Compress.unreadable("a.txt"), refusal(vault, trip))
        }
    }

    @Test fun aClosedSheetStopsTheWalkBetweenPagesOfOneFolder() = runBlocking {
        FakeDrive().use { server ->
            val tripId = server.folder(server.root, "Trip")
            val a = server.file(tripId, "a.txt", "a".toByteArray())
            val vault = vaultOver(server)
            val trip = vault.listChildren(server.root).single { it.id == tripId }
            val job = Job()
            val pages = serveTrip(server, tripId, last = 3) { page ->
                // The sheet closes as the first page is answered.
                if (page == 1) job.cancel()
                listOf(server.node(a).json())
            }
            try {
                withContext(job) { Compress.walk(vault, listOf(trip)) }
                fail("the walk went on after its sheet closed")
            } catch (_: CancellationException) {
            }
            assertEquals(1, pages())
        }
    }
}
