package com.hushos.app.data.photos

import com.hushos.app.data.photos.BackupStands.COMPARES
import com.hushos.app.data.photos.BackupStands.HIDDEN
import com.hushos.app.data.photos.BackupStands.IN_HUSHOS
import com.hushos.app.data.photos.BackupStands.MAY_BE_THERE
import com.hushos.app.data.photos.BackupStands.NO_ROOM
import com.hushos.app.data.photos.BackupStands.OLDER
import com.hushos.app.data.photos.BackupStands.TOO_LARGE
import com.hushos.app.data.photos.BackupStands.WAITS
import com.hushos.app.data.vault.BackupOpener
import com.hushos.app.ui.photos.BackupCard
import com.hushos.app.ui.photos.BackupWait
import com.hushos.app.ui.photos.BackupWords
import com.hushos.app.ui.photos.backupStatus
import com.hushos.core.BackupHold
import com.hushos.core.BackupStop
import com.hushos.core.PhotoLoss
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/* What the screens say after a run (BackupSeen.kt). Going wrong they call photos backed up that aren't; the iPhone's twin is BackupSeenTests.swift. */
class BackupSeenTest {
    private fun seen(end: BackupEnd?, vararg counts: Pair<BackupStands, Int>, size: Long = 0) = BackupSeen(mapOf(*counts), size, 5, end)

    /* Fails if anything but every photo there, with none lost since, is called backed up. */
    @Test
    fun onlyAllOfThemAreBackedUp() {
        assertEquals(BackupSays.Done(3, 5), seen(BackupEnd.THROUGH, IN_HUSHOS to 3).says())
        assertEquals("one the phone has no more", BackupSays.Partly(3, 3), seen(BackupEnd.THROUGH, IN_HUSHOS to 3).says(allLost = 1))
        assertEquals("one it has", BackupSays.Partly(2, 3), seen(BackupEnd.THROUGH, IN_HUSHOS to 3).copy(lost = mapOf(PhotoLoss.LOST_THERE to 1), unsound = 1).says(allLost = 1))
        for (other in listOf(WAITS, COMPARES, HIDDEN, MAY_BE_THERE, NO_ROOM, TOO_LARGE, OLDER)) for (end in BackupEnd.entries + null) {
            val says = seen(end, IN_HUSHOS to 3, other to 1).says()
            assertEquals("$other $end", false, says is BackupSays.Done)
        }
    }

    /* Fails if a run that didn't look at every photo calls them all backed up, or if one that only has to compare some calls them missing. */
    @Test
    fun onlyAWholeLookSaysSo() {
        for (end in listOf(null, BackupEnd.LATER, BackupEnd.OFFLINE, BackupEnd.COSTLY, BackupEnd.BATTERY)) {
            val part = seen(end, IN_HUSHOS to 3).copy(whole = false)
            assertEquals("$end", false, part.says() is BackupSays.Done)
            assertEquals("both $end", false, BackupSeen.together(listOf(seen(BackupEnd.THROUGH, IN_HUSHOS to 3), part)).says() is BackupSays.Done)
        }
        assertEquals("what it waits for", BackupSays.Held(BackupHold.COSTLY, 0, 0), seen(BackupEnd.COSTLY, IN_HUSHOS to 3).copy(whole = false).says())
        assertEquals("a folder no run has got to", BackupSays.Going(3, 3), BackupSeen.together(listOf(seen(BackupEnd.THROUGH, IN_HUSHOS to 3), BackupSeen.UNSEEN)).says())
        assertEquals(BackupSays.Checking(3, 4), seen(BackupEnd.THROUGH, IN_HUSHOS to 3, COMPARES to 1).says())
        assertEquals("the one that is missing goes up again", BackupSays.Going(3, 4),
            seen(null, IN_HUSHOS to 3, WAITS to 1).copy(lost = mapOf(PhotoLoss.MISSING to 1), unsound = 0).says(allLost = 1))
    }

    /* Fails if a phone that waits for Wi-Fi says it is sending, or names the photos that wait for something else. */
    @Test
    fun whatItWaitsForIsSaid() {
        val held = seen(BackupEnd.COSTLY, IN_HUSHOS to 3, WAITS to 2, COMPARES to 1, NO_ROOM to 4, size = 70)
        assertEquals(BackupSays.Held(BackupHold.COSTLY, 3, 70), held.says())
        assertEquals("nothing waits for it", BackupSays.Partly(3, 7), seen(BackupEnd.COSTLY, IN_HUSHOS to 3, NO_ROOM to 4).says())
        assertEquals(BackupSays.Full(2), seen(BackupEnd.FULL, IN_HUSHOS to 3, WAITS to 2).says())
        assertEquals(BackupSays.Going(3, 5), seen(null, IN_HUSHOS to 3, WAITS to 1, COMPARES to 1).says())
        assertEquals(BackupSays.Checking(3, 4), seen(BackupEnd.LATER, IN_HUSHOS to 3, COMPARES to 1).says())
        assertEquals("those only compared may be there", BackupSays.Full(2), seen(BackupEnd.FULL, IN_HUSHOS to 3, WAITS to 2, COMPARES to 3).says())
        assertEquals("compared as well", BackupSays.Checking(5, 6), seen(null, IN_HUSHOS to 3, OLDER to 2, COMPARES to 1).says())
        assertEquals(BackupSays.Older(2), seen(BackupEnd.THROUGH, IN_HUSHOS to 3, OLDER to 2).says())
        assertEquals("the answer it needs comes first", BackupSays.Stuck(BackupEnd.GONE), seen(BackupEnd.GONE, IN_HUSHOS to 3).says())
    }

    /* Two picked folders. Fails if the one that is through hides the one that isn't. */
    @Test
    fun twoFoldersAreSaidAsOne() {
        val (all, some) = seen(BackupEnd.THROUGH, IN_HUSHOS to 3) to seen(BackupEnd.FULL, IN_HUSHOS to 1, WAITS to 2)
        assertEquals(BackupSays.Full(2), BackupSeen.together(listOf(all, some)).says())
        assertEquals(BackupSays.Full(2), BackupSeen.together(listOf(some, all)).says())
        assertEquals(BackupSays.Going(4, 6), BackupSeen.together(listOf(all, some.copy(end = null))).says())
        val trash = seen(BackupEnd.TRASH, IN_HUSHOS to 1)
        assertEquals("the other was cut short", BackupSays.Stuck(BackupEnd.TRASH), BackupSeen.together(listOf(all.copy(end = null), trash)).says())
        for (order in listOf(listOf(all, trash, BackupSeen.UNSEEN), listOf(BackupSeen.UNSEEN, all, trash), listOf(all, BackupSeen.UNSEEN, trash))) assertEquals("one no run has got to", BackupSays.Stuck(BackupEnd.TRASH), BackupSeen.together(order).says())
        val costly = seen(BackupEnd.COSTLY, IN_HUSHOS to 1, WAITS to 2, size = 70)
        val through = seen(BackupEnd.THROUGH, IN_HUSHOS to 3, WAITS to 1)
        for (unseen in listOf<(BackupSeen) -> List<BackupSeen>>({ listOf(it, BackupSeen.UNSEEN) }, { listOf(BackupSeen.UNSEEN, it) })) {
            assertEquals("what holds up the one holds up the other", BackupSays.Held(BackupHold.COSTLY, 2, 70), BackupSeen.together(unseen(costly)).says())
            assertEquals("the pass isn't over", BackupSays.Going(3, 4), BackupSeen.together(unseen(through)).says())
        }
    }

    /* Who can see the photos. Fails if two people are said as one, if the count of those nobody can name is lost, if a name is shown with hidden signs in it, or if anybody but a contact goes by a name. */
    @Test
    fun noTwoPeopleAreSaidAsOne() {
        fun person(id: String, name: String?, email: String? = null) = BackupOpener("person:$id", contact = name, email = email)
        val sams = listOf(person("1", "Sam", "sam@one.test"), person("2", "Sam", "sam@two.test"))
        assertEquals("You, sam@one.test and sam@two.test", BackupWords.who(sams))
        assertEquals("You, Sam and Maya", BackupWords.who(listOf(sams[0], sams[0], person("3", "Maya", "sam@one.test"))))
        assertEquals("You and 2 people called Sam", BackupWords.who(listOf(person("1", "Sam"), person("2", "Sam"))))
        assertEquals("You and 2 people", BackupWords.who(listOf(person("1", null), person("2", null))))
        assertEquals(listOf("Sam@one.test", "Sam@two.test"), BackupWords.people(sams, null).map { it.name })
        assertEquals("You and anyone with the link", BackupWords.who(listOf(BackupOpener("link:1"), BackupOpener("link:2"))))
        assertEquals("turned round by a hidden sign", "You and Sam", BackupWords.who(listOf(person("1", "S\u202Eam"))))
        assertEquals("no contact", "You and sam@one.test", BackupWords.who(listOf(person("1", null, "sam@one.test"))))
        val family = BackupOpener("family:1")
        assertEquals(listOf("Sam, and everyone in Lindqvist, now or later, will see new photos, with location and time.", "Anyone in the family can delete them."), BackupWords.consent(listOf(person("1", "Sam"), family), "Lindqvist"))
        assertEquals(listOf("Sam will see new photos, with location and time."), BackupWords.consent(listOf(person("1", "Sam")), null))
    }

    /* A video is partly there, and its app leaves the file out for now. Fails if that is called all backed up. */
    @Test
    fun aVideoOnItsWayIsNotThere() {
        val found = BackupFound(seen(BackupEnd.THROUGH, IN_HUSHOS to 3), emptyList(), emptyMap(), BackupLarge(1, 5, 10))
        assertEquals(BackupSays.Going(3, 3), found.says())
        assertEquals(BackupSays.Done(3, 5), found.copy(large = null).says())
        assertEquals("one is asked about", BackupSays.Partly(3, 4), found.copy(large = null, asked = listOf(AskedPhoto(PhotoRef("4"), ""))).says())
    }

    /* Fails if the app, closed and opened, forgets what a run found, or trips over what a later version wrote. */
    @Test
    fun itIsReadBackAsItWas() {
        for (its in listOf(seen(null, IN_HUSHOS to 3, WAITS to 1, size = 9).copy(lost = mapOf(PhotoLoss.MISSING to 2), unsound = 1, whole = false), seen(BackupEnd.BATTERY).copy(last = null))) assertEquals(its, BackupSeen.from(its.record()))
        assertNull(BackupSeen.from(seen(BackupEnd.THROUGH).record().replace("THROUGH", "ELSEWHERE")))
    }

    /* Fails if an ending that needs the person, or time, passes for a run that got to every photo. */
    @Test
    fun onlyThroughIsThrough() {
        val others = BackupStop.entries.map { BackupEnds.Stopped(it) } + BackupHold.entries.map { BackupEnds.Held(it) } + listOf(BackupEnds.Asks(null), BackupEnds.Unchecked, BackupEnds.PhotosClosed)
        assertEquals(emptyList<BackupEnds>(), others.filter { BackupSeen.end(it).let { end -> end == null || end == BackupEnd.THROUGH } })
        assertNull("nothing is said of a folder nobody backs up to", BackupSeen.end(BackupEnds.NotChosen))
    }

    /* Older photos wait for an answer. Fails if that hides what else isn't in HushOS any more, or never got there. */
    @Test
    fun theQuestionHidesNoTrouble() {
        val found = BackupFound(seen(BackupEnd.THROUGH, IN_HUSHOS to 5, OLDER to 2, TOO_LARGE to 1).copy(lost = mapOf(PhotoLoss.LOST_THERE to 1), unsound = 1, videos = mapOf(TOO_LARGE to 1)), listOf(AskedPhoto(PhotoRef("9"), "")), mapOf(PhotoLoss.LOST_THERE to 1), null)
        val card = BackupWords.card(backupStatus(found, "Summer") { "" }!!)
        assertEquals("2 photos aren’t in HushOS", card.title)
        assertEquals("${card.reasons}", 3, card.reasons.size)
        assertEquals("what can be done about them stays", 1, card.reasons.count { it.anyway != null })
    }

    /* Fails if photos wait and the card gives no reason, gives one a button that does nothing for it, or takes an unanswered question for trouble. */
    @Test
    fun eachReasonHasItsWordsAndOnlyOneAButton() {
        fun card(vararg counts: Pair<BackupStands, Int>, asked: Int = 0, videos: Map<BackupStands, Int> = emptyMap(), lost: Pair<Int, Int> = 0 to 0, large: BackupLarge? = null, end: BackupEnd = BackupEnd.THROUGH): BackupCard {
            fun of(photos: Int) = if (photos == 0) emptyMap() else mapOf(PhotoLoss.LOST_THERE to photos)
            val found = BackupFound(seen(end, *counts).copy(lost = of(lost.first), unsound = lost.first, videos = videos), List(asked) { AskedPhoto(PhotoRef("$it"), "") }, of(lost.second), large)
            return BackupWords.card(backupStatus(found, "Summer") { "Last photo today" }!!)
        }
        val card = card(IN_HUSHOS to 3, MAY_BE_THERE to 2, NO_ROOM to 1, asked = 2, videos = mapOf(NO_ROOM to 1))
        assertEquals("3 of 6 backed up", card.title)
        assertEquals(listOf("2 photos may already be in HushOS, in files that can’t be opened here." to BackupWait.MAYBE,
            "1 video is waiting: this phone doesn’t have enough free space to get it ready." to null), card.reasons.map { it.words to it.anyway })
        assertEquals(listOf("3 items are waiting: this phone doesn’t have enough free space to get them ready.", "2 photos are too large for this server."),
            card(IN_HUSHOS to 3, NO_ROOM to 3, TOO_LARGE to 2, videos = mapOf(NO_ROOM to 1)).reasons.map { it.words })
        assertEquals(listOf("1 photo is waiting: this phone doesn’t have enough free space to get it ready.", "2 videos are too large for this server."),
            card(IN_HUSHOS to 3, NO_ROOM to 1, TOO_LARGE to 2, videos = mapOf(TOO_LARGE to 2)).reasons.map { it.words })
        assertEquals(listOf("1 photo couldn’t be sent. HushOS will try again."), card(IN_HUSHOS to 3, WAITS to 1).reasons.map { it.words })
        assertEquals("Last photo today · 3 photos and videos", card(IN_HUSHOS to 3).line)
        val gone = card(IN_HUSHOS to 5, lost = 2 to 3)
        assertEquals("3 of 5 backed up", gone.title)
        assertEquals(listOf("2 backed-up photos were deleted or changed in Summer. They’re still on this phone.",
            "1 backed-up photo was deleted or changed in Summer."), gone.reasons.map { it.words })
        val going = card(IN_HUSHOS to 3, WAITS to 1, end = BackupEnd.LATER, large = BackupLarge(1, 1_288_490_189, 5_368_709_120))
        assertEquals("3 of 4 · newest first\n1 video, 1.2 of 5 GB", going.line)
        val unseen = BackupFound(BackupSeen.UNSEEN.copy(end = BackupEnd.LATER), emptyList(), emptyMap(), null)
        assertEquals("nothing counted yet", null, BackupWords.card(backupStatus(unseen, "Summer") { "" }!!).line)
        assertEquals("This server needs an update", card(IN_HUSHOS to 3, WAITS to 1, end = BackupEnd.SERVER).title)
        assertEquals("Your backup folder is in the Trash", card(IN_HUSHOS to 3, WAITS to 1, end = BackupEnd.TRASH).title)
    }
}
