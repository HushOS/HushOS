package com.hushos.app.data.account

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/* Invite friends' reply: the space somebody has earned and can still earn, in the web's words (invite.ts). The iPhone has the twin. */
class InviteTest {
    private val gb = 1_073_741_824L

    private fun reward(count: Int, earned: Long, bonus: Long, cap: Long): JSONObject =
        JSONObject().put("count", count).put("bytes", "${earned * gb}").put("bonusBytes", "${bonus * gb}").put("capBytes", "${cap * gb}")

    private fun reply(joined: Int = 0, signup: JSONObject = reward(0, 0, 1, 5), paid: JSONObject = reward(0, 0, 5, 50)): JSONObject =
        JSONObject().put("code", "k7wq2mzp").put("url", "https://hushos.com/r/k7wq2mzp").put("joined", joined).put("affiliates", JSONArray()).put("signup", signup).put("paid", paid)

    private fun rows(reply: JSONObject, sells: Boolean = true, pooled: Boolean = false) = Invite.from(reply)!!.rows(sells, pooled).associateBy { it.title }

    @Test
    fun whatFriendsBringIsSaidAsFarAsItHasCome() {
        val none = rows(reply())
        assertEquals(Invite.Row("When a friend joins", "1 GB for each of you", "Up to 5 GB", Invite.Seats(0, 5)), none["When a friend joins"])
        assertEquals(Invite.Row("When they take a plan", "5 GB for you", "Up to 50 GB"), none["When they take a plan"])
        val two = rows(reply(2, reward(2, 2, 1, 5), reward(1, 5, 5, 50)))
        assertEquals("2 joined · 2 of 5 GB", two["When a friend joins"]?.progress)
        assertEquals(Invite.Seats(2, 5), two["When a friend joins"]?.seats)
        assertEquals("1 took a plan · 5 of 50 GB", two["When they take a plan"]?.progress)
        // Everything earned: a friend still gets theirs, and the message that goes with the link doesn't promise more.
        val full = reply(12, reward(5, 5, 1, 5), reward(10, 50, 5, 50))
        assertEquals("1 GB for your friend", rows(full)["When a friend joins"]?.text)
        assertEquals("12 joined · all 5 GB", rows(full)["When a friend joins"]?.progress)
        assertEquals("You have the most you can earn", rows(full)["When they take a plan"]?.text)
        assertEquals("You get 1 GB more space.", Invite.from(full)?.message)
        assertEquals("We both get 1 GB more space.", Invite.from(reply())?.message)
    }

    @Test
    fun theMostIsAWholeNumberOfFriends() {
        // 2 GB a friend and a most of 5 GB: the third brings nothing, so nobody is told they can earn 5.
        val odd = rows(reply(1, reward(1, 2, 2, 5)))["When a friend joins"]
        assertEquals("1 joined · 2 of 4 GB", odd?.progress)
        assertEquals(Invite.Seats(1, 2), odd?.seats)
        // The bonus changed since: what was earned stands, and no seat does for the same space as another.
        val changed = rows(reply(2, reward(2, 2, 2, 6)))["When a friend joins"]
        assertEquals("2 joined · 2 of 6 GB", changed?.progress)
        assertNull(changed?.seats)
        // The most was lowered under what was earned: it is all still theirs.
        assertEquals("5 joined · all 5 GB", rows(reply(5, reward(5, 5, 1, 3)))["When a friend joins"]?.progress)
    }

    @Test
    fun whatWasEarnedStaysSaidWhereItIsNoLongerGiven() {
        val off = reply(3, reward(2, 2, 0, 0), reward(1, 5, 5, 50))
        val kept = rows(off, sells = false)
        assertEquals(Invite.Row("When a friend joins", "You earned 2 GB", "3 joined"), kept["When a friend joins"])
        assertEquals(Invite.Row("When they take a plan", "You earned 5 GB", "1 took a plan"), kept["When they take a plan"])
        assertNull(Invite.from(off)?.message)
        // Never earned and not given, or no plans to take: not offered.
        assertNull(rows(reply(), sells = false)["When they take a plan"])
        val nothing = Invite.from(reply(0, reward(0, 0, 0, 0)))!!
        assertFalse(nothing.earns(sells = false))
        assertEquals(listOf("Friends who joined", "What you see"), nothing.rows(sells = false, pooled = true).map { it.title })
        // On a family's plan what friends brought waits, and is said to.
        assertEquals("Kept in case you leave it", rows(reply(), pooled = true)["On your family plan"]?.text)
    }

    @Test
    fun spaceIsNeverGuessedFromAReplyThatDoesNotSayIt() {
        for ((key, value) in listOf("bytes" to 1, "bytes" to "-1", "bytes" to "1.5", "bytes" to "", "bonusBytes" to JSONObject.NULL, "count" to -1, "count" to "2")) {
            val bad = reward(0, 0, 1, 5).put(key, value)
            assertNull("$key $value", Invite.from(reply(signup = bad)))
            assertNull("$key $value", Invite.from(reply(paid = bad)))
        }
        assertNull(InviteAnswer.read(200, JSONObject()))
        assertNull(InviteAnswer.read(500, reply()))
        // Only a server that doesn't know the page takes the row away.
        assertEquals(InviteAnswer.None, InviteAnswer.read(404, JSONObject()))
    }
}
