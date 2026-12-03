package com.hushos.app.data.platform

import com.hushos.client.Feed
import com.hushos.client.FeedAnswer
import com.hushos.client.FeedException
import com.hushos.client.FeedStep
import com.hushos.client.MirrorState
import com.hushos.client.OpenRow
import com.hushos.client.Place
import com.hushos.client.Standing
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * The client crate through its Kotlin, from the one library it shares with the core: a first sync, step by step. What the
 * steps decide is tested in Rust (crates/hushos-client); this is that they cross.
 */
class ClientLibraryTest {
    // `later` is a field this version doesn't know: the row has to come back with it.
    private fun node(id: String, parent: String?, kind: String, seq: Int) =
        """{"id":"$id","workspaceId":"w","parentId":${parent?.let { "\"$it\"" }},"kind":"$kind","trashedAt":null,"changeSeq":$seq,"keyEpoch":1,"later":{"é":[1, 2]}}"""

    @Test
    fun aFirstSyncComesThroughWhole() {
        val rows = listOf(node("top", null, "folder", 1), node("photo", "top", "file", 2))
        val changes = rows.mapIndexed { at, row -> """{"kind":"node","changeSeq":${at + 1},"node":$row}""" }.joinToString(",")
        Feed("w").use { feed ->
            assertEquals(FeedStep.ReadState, feed.begin(1_800_000_000_000uL))
            assertThrows(FeedException.Busy::class.java) { feed.begin(1_800_000_000_000uL) }
            val empty = MirrorState(generation = 0uL, cursor = 0uL, whole = false, fillingSince = null)
            assertEquals(FeedStep.Ask(since = 0uL, limit = 500u), feed.answer(FeedAnswer.State(empty)))
            // An answer to another step is a fault in the app, and changes nothing.
            assertThrows(FeedException.Unexpected::class.java) { feed.answer(FeedAnswer.Committed) }

            val page = """{"changes":[$changes],"nextCursor":2,"hasMore":false,"resync":false}"""
            val batch = (feed.answer(FeedAnswer.Page(page)) as FeedStep.Commit).batch
            assertEquals(empty, batch.expect)
            assertEquals(2uL, batch.next.cursor)
            assertTrue(batch.next.whole)
            assertEquals(mapOf("top" to rows[0], "photo" to rows[1]), batch.puts.associate { it.shape.id to it.body })

            var step = feed.answer(FeedAnswer.Committed)
            if (step == FeedStep.ReadRows) step = feed.answer(FeedAnswer.Rows(batch.next, batch.puts.map { it.shape }))
            assertEquals(FeedStep.Open(listOf(OpenRow("top", 1uL), OpenRow("photo", 2uL))), step)
            val report = (feed.answer(FeedAnswer.Opened(listOf("photo"))) as FeedStep.Finished).report
            assertTrue(report.built && report.reachedHead)
            assertFalse(report.partial)
            assertNull(report.failure)
            assertEquals(listOf("photo"), feed.children("top"))
            assertEquals(Place(parent = "top", changeSeq = 2uL, standing = Standing.LIVE, opened = false), feed.place("photo"))
            assertNull(feed.place("nowhere"))
        }
    }
}
