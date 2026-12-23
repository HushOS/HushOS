package com.hushos.app.data.account

import com.hushos.app.ui.drive.formatSpace
import org.json.JSONObject

/*
 * Invite friends (`GET /api/billing/referrals`; packages/billing/src/api.ts, ReferralSummary): the
 * account's link and code, and the space friends brought. Every figure is the server's: a self-hosted
 * one can give another amount, another most, or nothing at all. Only how many joined, never who. The
 * rules and words are the web's (apps/web/src/lib/billing/invite.ts and its page), and the iPhone's.
 */
data class Invite(val code: String, val url: String, val joined: Int, val signup: Reward, val paid: Reward) {
    /* One kind of reward: how many friends it came from, what it has given, what one more gives, and the most. */
    data class Reward(val count: Int, val earned: Long, val bonus: Long, private val cap: Long) {
        /* A friend brings a whole bonus or none, so the most is a number of bonuses, not the cap itself. */
        private val left: Long get() = if (bonus > 0 && cap > earned) (cap - earned) / bonus else 0
        val most: Long get() = earned + left * bonus
        /* Whether this server gives it at all. */
        val given: Boolean get() = bonus > 0
        val full: Boolean get() = left == 0L

        /* How far it has come: "Up to 5 GB", "2 joined · 2 of 5 GB", "12 joined · all 5 GB". */
        internal fun progress(number: Int, did: String): String {
            val who = if (number > 0) "$number $did" else null
            val space = when {
                most == 0L -> null
                earned == 0L -> "${if (who == null) "Up" else "up"} to ${formatSpace(most)}"
                full -> "all ${formatSpace(earned)}"
                else -> outOf()
            }
            return listOfNotNull(who, space).joinToString(" · ")
        }

        /* "2 of 5 GB", or "500 MB of 1 GB" where the units differ. */
        private fun outOf(): String {
            val all = formatSpace(most)
            return "${formatSpace(earned).removeSuffix(all.substring(all.lastIndexOf(' ')))} of $all"
        }

        /*
         * One seat for each friend who can still bring space, or has; words alone outside 2 to 10. Where that many of
         * today's bonus isn't what was earned, the bonus has changed since, and no seat stands for the same space as another.
         */
        val seats: Seats? get() {
            if (!given || count > 10 || earned % bonus != 0L || earned / bonus != count.toLong()) return null
            val total = most / bonus
            return if (total in 2..10) Seats(count, total.toInt()) else null
        }

        companion object {
            /* Null unless all four are there: space somebody is owed is never guessed. */
            internal fun from(json: JSONObject?): Reward? {
                json ?: return null
                return Reward((json.opt("count") as? Int)?.takeIf { it >= 0 } ?: return null, bytes(json, "bytes") ?: return null, bytes(json, "bonusBytes") ?: return null, bytes(json, "capBytes") ?: return null)
            }

            /* Bytes come as digits in a string; more than fit a phone's number are the most that do. */
            private fun bytes(json: JSONObject, key: String): Long? =
                (json.opt(key) as? String)?.takeIf { text -> text.isNotEmpty() && text.all { it in '0'..'9' } }?.let { it.toLongOrNull() ?: Long.MAX_VALUE }
        }
    }

    data class Seats(val taken: Int, val total: Int)

    /* One line of the page: what it is, what it says, how far it has come. */
    data class Row(val title: String, val text: String, val progress: String? = null, val seats: Seats? = null)

    /* The link as it reads: without the https:// every one has. */
    val shownLink: String get() = url.removePrefix("https://")

    /* What goes with the link when it is shared; nothing where a friend brings no space. */
    val message: String? get() = if (signup.given) "${if (signup.full) "You" else "We both"} get ${formatSpace(signup.bonus)} more space." else null

    // A reward that is off, or a server that sells no plans, still shows what was earned before.
    private val showsSignup: Boolean get() = signup.given || signup.earned > 0
    private fun plansPay(sells: Boolean) = sells && paid.given && paid.most > 0
    private fun showsPaid(sells: Boolean) = plansPay(sells) || paid.earned > 0
    /* Whether there is, or was, anything to earn: the rows are "Space you earn" then. `sells`: whether this server sells plans. */
    fun earns(sells: Boolean): Boolean = showsSignup || showsPaid(sells)

    /* `pooled`: the storage is a family's while on its plan, and what friends brought waits. */
    fun rows(sells: Boolean, pooled: Boolean): List<Row> = buildList {
        val bonus = formatSpace(signup.bonus)
        if (showsSignup) add(Row(
            "When a friend joins",
            if (!signup.given) "You earned ${formatSpace(signup.earned)}" else if (signup.full) "$bonus for your friend" else "$bonus for each of you",
            if (signup.given) signup.progress(joined, "joined") else "$joined joined", signup.seats,
        )) else add(Row("Friends who joined", if (joined > 0) "$joined" else "None yet"))
        if (showsPaid(sells)) {
            val pays = plansPay(sells)
            add(Row(
                "When they take a plan",
                if (!pays) "You earned ${formatSpace(paid.earned)}" else if (paid.full) "You have the most you can earn" else "${formatSpace(paid.bonus)} for you",
                if (pays) paid.progress(paid.count, "took a plan") else "${paid.count} took a plan",
            ))
        }
        if (earns(sells)) {
            if (pooled) add(Row("On your family plan", "Kept in case you leave it"))
            add(Row("How long it lasts", "As long as you have your account"))
        }
        add(Row("What you see", "How many joined, never who they are or their files"))
    }

    companion object {
        /* Null when the body isn't an invite. */
        internal fun from(json: JSONObject): Invite? {
            val code = (json.opt("code") as? String)?.ifEmpty { null } ?: return null
            val url = (json.opt("url") as? String)?.takeIf { it.startsWith("https://") || it.startsWith("http://") } ?: return null
            val joined = (json.opt("joined") as? Int)?.takeIf { it >= 0 } ?: return null
            return Invite(code, url, joined, Reward.from(json.optJSONObject("signup")) ?: return null, Reward.from(json.optJSONObject("paid")) ?: return null)
        }
    }
}

/* What a server says of the account's invite; an older one doesn't know the page, and Settings has no row for it. */
sealed interface InviteAnswer {
    data object None : InviteAnswer
    data class Served(val invite: Invite) : InviteAnswer

    companion object {
        internal fun read(status: Int, body: JSONObject): InviteAnswer? = when (status) {
            404 -> None
            200 -> Invite.from(body)?.let(::Served)
            else -> null
        }
    }
}
