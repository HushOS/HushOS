package com.hushos.app.data.families

import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.vault.ownIdentities
import com.hushos.app.data.vault.prepareLedger
import com.hushos.core.ChainRoute
import com.hushos.core.RosterCall
import org.json.JSONObject

/*
 * A family's stand-in asking to take it over, and taking it over (docs/groups-design.md 3.7). Taking over is a call of the outbox
 * like every other change of the family, kept and sent again, though whoever makes it doesn't manage the family until it lands.
 * The web's twin is lib/families/taking-over.ts, the iPhone's FamilyTakingOver.swift.
 */
object TakeoverWords {
    const val NOT_STAND_IN = "You’re not the stand-in any more."
    const val PAUSED = "A manager paused your changes for now."
    fun askFrom(day: String) = "Someone asked recently. You can ask from $day."
    fun from(day: String) = "You can take over from $day."
    /* In the stand-in's row, for everybody in the family: nothing happens by itself once the day has come. */
    fun whenReady(ready: Long, past: Boolean) = if (past) "Can take over now" else "Can take over from ${TakeoverTime.day(ready)}"
    const val ENDED = "The takeover has ended."
    fun landed(family: String) = "You now manage $family"

    /* What a refusal of asking or taking over says; null where it is none of its own. */
    fun of(code: String?, data: JSONObject?): String? {
        val day = data?.optString("readyAt")?.let { FamilyTakeover("", it).ready }?.let { TakeoverTime.day(it) }
        return when (code) {
            "takeover-wait" -> day?.let(::askFrom)
            "takeover-not-due" -> day?.let(::from) ?: ENDED
            "held" -> PAUSED
            "forbidden" -> NOT_STAND_IN
            "unsupported" -> StandInWords.NOT_OFFERED
            else -> null
        }
    }
}

/*
 * Asked: everybody who manages the family is told, and the server counts the days. Null once it runs, else why not. In the
 * family's turn with what follows from the answer: a not-member from before a check accepted the family never ends it after.
 */
fun FamilySync.askTakeover(summary: GroupSummary): String? = exclusive(summary.id) {
    notMemberWipes(summary.id) {
        val answer = api.askTakeover(summary.id)
        when {
            answer.status in 200..299 -> null.also { outdateLists() }
            answer.status == 404 && answer.code == "not-member" -> throw GroupsApiError(404, answer.code, FamilyWords.NOT_IN_FAMILY)
            else -> TakeoverWords.of(answer.code, answer.data) ?: "Couldn’t ask. ${callWords(answer, null, summary.name)}"
        }
    }
}

/* The list just synced says that this account manages the family already: what was asked for is so. */
private class ManagesAlready : Exception()

/*
 * Taking over. Whether this account is still the stand-in is asked of the list just synced, never of the page this was pressed on.
 * Somebody else's change first, or a manager who left meanwhile: read again and made again, three times at most.
 */
fun FamilySync.takeOver(summary: GroupSummary): RoleEnd = exclusive(summary.id) {
    notMemberLetsGo(summary.id, { RoleEnd.Wiped }) {
        val kept = resumeTakeoverInTurn(summary)
        // One that had landed is no word of who manages now: the list is.
        if (kept != null && kept != CallEnd.Landed && !madeAgain(kept)) return@notMemberLetsGo ended(kept)
        repeat(3) {
            val staged = try {
                // It takes nobody's new keys, and needs no family key opened: a stand-in can do neither.
                stageOver(summary, listsKeys = true) { view, revision, identities -> takeoverCall(summary.id, view, revision, identities) }
            } catch (_: ManagesAlready) {
                return@notMemberLetsGo RoleEnd.Landed
            }
            val sent = when (staged) {
                is Staged.Call -> try {
                    sendKept(summary, staged.kept)
                } catch (failed: Exception) {
                    if (failed is NotAuthenticated || failed is kotlinx.coroutines.CancellationException || failed is GroupsApiError && failed.isNotMember) throw failed
                    CallEnd.Pending(GroupsApiError.NO_ANSWER)
                }
                is Staged.Refused -> return@notMemberLetsGo RoleEnd.Refused(staged.words)
                Staged.Wiped -> return@notMemberLetsGo RoleEnd.Wiped
                Staged.Waiting -> return@notMemberLetsGo RoleEnd.Waiting(earlierWaiting(summary.name))
                Staged.Unchanged -> return@notMemberLetsGo RoleEnd.Landed
            }
            if (!madeAgain(sent)) return@notMemberLetsGo ended(sent)
        }
        RoleEnd.Refused("${summary.name} keeps changing. Try again in a moment.")
    }
}

private fun madeAgain(end: CallEnd) = end == CallEnd.Stale || end is CallEnd.Refused && end.code == "members-changed"

private fun ended(end: CallEnd): RoleEnd = when (end) {
    CallEnd.Landed -> RoleEnd.Landed
    CallEnd.Wiped -> RoleEnd.Wiped
    is CallEnd.Pending -> RoleEnd.Pending(end.reason)
    is CallEnd.Refused -> RoleEnd.Refused(end.words, code = end.code)
    CallEnd.Stale, CallEnd.OtherKeys, CallEnd.Other, CallEnd.Withheld -> RoleEnd.Refused("Nothing was changed.")
}

/*
 * A take-over kept here without an answer, sent again as it was signed: what it came to, null where none is kept. Everything else
 * the outbox holds for the family is left alone, since only somebody who manages it sends those (resumeOutbox).
 */
fun FamilySync.resumeTakeover(summary: GroupSummary, told: (ChainRoute?, CallEnd) -> Unit = { _, _ -> }): CallEnd? {
    if (outbox.list(userId, summary.id).isEmpty()) return null
    return exclusive(summary.id) { notMemberLetsGo(summary.id, { CallEnd.Wiped }) { resumeTakeoverInTurn(summary, told) } }
}

/* Whether this account manages the family now, by the server; without an answer, not known to. */
internal fun FamilySync.managesNow(groupId: String): Boolean = try {
    api.group(groupId).members.any { it.userId.equals(userId, ignoreCase = true) && it.state == "active" && "members" in it.roles }
} catch (failed: GroupsApiError) {
    if (failed.isNotMember) throw failed
    false
}

private fun FamilySync.resumeTakeoverInTurn(summary: GroupSummary, told: ((ChainRoute?, CallEnd) -> Unit)? = null): CallEnd? {
    val waiting = outbox.list(userId, summary.id)
    // The family may not have been read yet since the app started, and a kept call opens only in an opened ledger.
    if (waiting.isNotEmpty()) vault.prepareLedger()
    for (kept in waiting) {
        val end = sendKept(summary, kept, only = ChainRoute.Takeover, told = told)
        if (end != CallEnd.Other) return end
    }
    return null
}

private fun FamilySync.takeoverCall(groupId: String, view: FamilyView, revision: ULong, identities: Map<String, MemberIdentity>): RosterCall {
    val me = userId.lowercase()
    if (manages(view, me)) throw ManagesAlready()
    if (view.standIn?.lowercase() != me) throw StageRefused(TakeoverWords.NOT_STAND_IN)
    fun unanswered(): Nothing = throw FamilyFailure(GroupsApiError.NO_ANSWER, unanswered = true)
    val served = identities[me]?.takeIf { it.identity != null } ?: unanswered()
    // Who manages by the list but left, or whose account is gone: the family's new key isn't for them.
    val here = api.group(groupId).members.filter { it.state == "active" }.mapTo(HashSet()) { it.userId.lowercase() }
    val left = view.members.filter { "members" in it.roles }.map { it.userId.lowercase() }.filter { it !in here }
    // Each other manager's key is the one their entry names: an earlier one where they replaced theirs since.
    val kems = identities.filterKeys { it != me }.mapNotNull { (id, at) -> (at.listedKemPublicKey ?: at.identity?.kemPublicKey)?.let { id to it } }.toMap()
    // This account's own earlier keys sign it, where the list still names those: replaced elsewhere, they are opened here first.
    val history = if (view.members.firstOrNull { it.userId.lowercase() == me }?.commitment.let { it != null && it == served.commitment }) emptyList() else {
        if (vault.servedIdentityKeys().kemPublicKey != served.identity?.kemPublicKey) unanswered()
        vault.prepareLedger()
        Auth.identityHistory(vault.context, vault.api.session)
    }
    return ledger.takeoverBody(vault.ownIdentities(), Auth.identity(vault.context, vault.api.session), groupId, revision, kems, left, served.links, history)
}
